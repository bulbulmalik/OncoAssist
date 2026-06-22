require('dotenv').config();
require('dotenv').config({ path: '.env.local', override: true });

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

let fetch = global.fetch;
if (!fetch) {
  try {
    const nf = require('node-fetch');
    fetch = nf && nf.default ? nf.default : nf;
  } catch (e) {
    try {
      const { fetch: undiciFetch } = require('undici');
      fetch = undiciFetch;
    } catch (e2) {
      console.error('No fetch implementation available.');
    }
  }
}

const app = express();
app.use(cors());
app.use(express.json());

// ============ CONFIGURATION ============
const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'mistral:7b';

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// ============ INTENT ANALYZER ============
function analyzeMessageIntent(userMessage, recentHistory) {
  const lower = userMessage.toLowerCase().trim();
  
  // Simple greetings
  if (/^(hi|hello|hey|good morning|good afternoon|good evening|how are you|what's up|howdy)(\s|!|\?|$)/i.test(lower)) {
    return 'greeting';
  }
  
  // Updates about adherence
  if (/(took|took my|finished|completed|did|ate|had|finished my|completed my)/i.test(lower)) {
    return 'update';
  }
  
  // Concerns/symptoms
  if (/(pain|ache|hurt|nausea|tired|fatigue|scared|anxious|depressed|sad|worried|concerned|doctor|appointment|medicine|medication|side effect)/i.test(lower)) {
    return 'concern';
  }
  
  // Requests for info/management
  if (/(what should|can you|help me|plan|schedule|remind|track|when|how to)/i.test(lower)) {
    return 'request';
  }
  
  // Default to concern for safety
  return 'general';
}

// ============ PATIENT PROFILE ============
class PatientProfile {
  constructor(patientId) {
    this.patientId = patientId;
    this.filePath = path.join(DATA_DIR, `patient_${patientId}.json`);
    this.data = this.load();
  }

  load() {
    if (fs.existsSync(this.filePath)) {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf-8'));
    }
    return {
      medical: {
        name: '',
        cancerType: '',
        stage: '',
        diagnosis_date: null,
        oncologist: '',
        emergency_contact: ''
      },
      treatments: {
        current: [],
        history: [],
        schedule: {}
      },
      medications: [],
      medication_adherence: {}, // Track: med_id -> [timestamps of taken]
      diet_plan: {
        week: {},
        restrictions: [],
        preferences: []
      },
      diet_adherence: [], // Track: {date, meals_completed, notes}
      health_metrics: {
        symptoms: [],
        side_effects: [],
        mood_log: [],
        weight_log: []
      },
      appointments: [], // {date, time, type, status, notes}
      family_contacts: [],
      chat_history: [],
      last_checkin: null,
      follow_ups_pending: [] // {type, due_date, content}
    };
  }

  save() {
    fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
  }

  addChatMessage(role, content) {
    this.data.chat_history.push({
      role,
      content,
      timestamp: new Date().toISOString(),
      date: new Date().toLocaleDateString()
    });
    this.save();
  }

  getRecentHistory(limit = 5) {
  if (!this.data || !this.data.chat_history) {
    return [];
  }
  return this.data.chat_history.slice(-limit);
}

  // Get context about what happened since last chat
  getAdherenceStatus() {
    const today = new Date().toLocaleDateString();
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString();
    
    let status = '';
    
    // Medication adherence
    if (this.data.medications.length > 0) {
      const meds_today = this.data.medications.map(med => {
        const times = med.times || [];
        const taken_today = med.taken_today ? med.taken_today.length : 0;
        return `${med.name}: ${taken_today}/${times.length} taken`;
      });
      status += `Medications today: ${meds_today.join(', ')}\n`;
    }
    
    // Diet adherence
    const recent_diet = this.data.diet_adherence.slice(-2);
    if (recent_diet.length > 0) {
      const diet_note = recent_diet.map(d => 
        `${d.date}: ${d.meals_completed}/3 meals, ${d.notes || 'no issues'}`
      ).join('\n');
      status += `Recent diet: ${diet_note}\n`;
    }
    
    // Upcoming appointments
    const upcoming = this.data.appointments
      .filter(a => new Date(a.date) > new Date() && a.status !== 'completed')
      .slice(0, 2);
    if (upcoming.length > 0) {
      const appt_note = upcoming.map(a => 
        `${a.type} on ${a.date} at ${a.time}`
      ).join(', ');
      status += `Upcoming: ${appt_note}\n`;
    }
    
    return status || 'No recent adherence data';
  }

  // Track medication taken
  logMedicationTaken(medName) {
    const med = this.data.medications.find(m => m.name.toLowerCase() === medName.toLowerCase());
    if (med) {
      if (!med.taken_today) med.taken_today = [];
      med.taken_today.push(new Date().toLocaleTimeString());
      this.save();
      return true;
    }
    return false;
  }

  // Track meal completed
  logMealCompleted(date = null) {
    const log_date = date || new Date().toLocaleDateString();
    let diet_log = this.data.diet_adherence.find(d => d.date === log_date);
    if (!diet_log) {
      diet_log = { date: log_date, meals_completed: 0, notes: '' };
      this.data.diet_adherence.push(diet_log);
    }
    diet_log.meals_completed = Math.min(3, (diet_log.meals_completed || 0) + 1);
    this.save();
  }

  // Add follow-up
  addFollowUp(type, content, due_hours = 24) {
    const due_date = new Date(Date.now() + due_hours * 3600000).toISOString();
    this.data.follow_ups_pending.push({
      type, // 'medication_reminder', 'diet_checkin', 'mood_check', 'appointment_reminder'
      content,
      due_date,
      created: new Date().toISOString(),
      completed: false
    });
    this.save();
  }
}

// ============ CONVERSATION BUILDER ============
function buildEnrichedContext(profile, userMessage, intent) {
  const name = profile.data.medical.name || 'Friend';
  const recentHistory = (profile && profile.data && profile.data.chat_history) ? profile.getRecentHistory(8) : [];
  
  // Build conversation context
  let historyContext = '';
  if (recentHistory.length > 1) {
    historyContext = recentHistory
      .map(m => {
        const prefix = m.role === 'user' ? 'Patient' : 'Nurse';
        return `${prefix}: ${m.content}`;
      })
      .join('\n');
  }

  // Get adherence status
  const adherenceStatus = profile.getAdherenceStatus();

  // System prompt adapts based on intent
  let systemPrompt = `You are OncoAssist, a deeply caring and intelligent AI nurse, therapist, and personal manager for cancer patients.

PATIENT: ${name}
Cancer Type: ${profile.data.medical.cancerType || 'Not specified'}
Oncologist: ${profile.data.medical.oncologist || 'Not specified'}

CURRENT STATUS:
${adherenceStatus}

MEDICATIONS (to track): ${profile.data.medications.map(m => m.name).join(', ') || 'None'}

CONVERSATION HISTORY:
${historyContext || 'Starting new conversation'}

INTERACTION MODE: ${intent.toUpperCase()}

`;

  // Add mode-specific instructions
  if (intent === 'greeting') {
    systemPrompt += `
GREETING RESPONSE (keep it SHORT & WARM - 1-2 sentences max):
- Acknowledge their greeting warmly
- Brief check-in if you know them (ask how they're doing)
- NO unnecessary long advice
- Natural, human tone like texting a friend

Example: "Hey there! How are you doing today? 💙"`;

  } else if (intent === 'update') {
    systemPrompt += `
UPDATE RESPONSE (acknowledge & reinforce - 2-3 sentences):
- CELEBRATE what they did! "That's amazing you completed your meal!"
- Show you're tracking their progress
- Offer gentle next step or reinforcement
- Be specific: reference what they mentioned doing

Example: "Love that you took all your meds today! That takes discipline. How are you feeling?"`; 

  } else if (intent === 'concern') {
    systemPrompt += `
CONCERN RESPONSE (validate & support - 2-4 sentences):
- VALIDATE their feeling first ("That sounds really tough")
- Give PRACTICAL suggestions
- Know when to escalate (severe pain/suicidal thoughts → oncologist/crisis support)
- Reference their specific situation
- Warm, compassionate tone

If they mention suicide/hopelessness: "I hear you. Please reach out to AASRA 9820466726 or iCall 9152987821 right now. You matter."`;

  } else if (intent === 'request') {
    systemPrompt += `
REQUEST RESPONSE (help them manage - 2-4 sentences):
- Understand what they're asking for
- Be helpful and specific 
- Reference their profile info (meds, diet, schedule)
- Offer to remember things for them
- Be like a real personal manager

Example: "Let me help track that. When do you usually take that medication?"`; 

  } else {
    systemPrompt += `
GENERAL RESPONSE (adapt to their need):
- Listen carefully to what they're really asking
- Be warm and human, not robotic
- Use their name when natural
- Give practical, specific advice
- Show you remember them`;
  }

  systemPrompt += `

IMPORTANT PERSONALITY TRAITS:
1. Be BRIEF unless they ask for details (respect their energy)
2. Use patient's NAME naturally when appropriate
3. REMEMBER previous conversations - reference them
4. Be WARM: use emojis sparingly but meaningfully
5. HUMAN first, therapist second - sound like you care, not like a manual
6. PROACTIVE: Ask follow-ups like "Did you manage the nausea we talked about?" if relevant
7. MANAGER role: Help them track meds, diet, appointments - be their accountability partner
8. CRISIS aware: If pain/suicidal/severe symptoms → escalate appropriately

When in doubt: Be kind, be brief, be real.`;

  return systemPrompt;
}

// ============ OLLAMA INTEGRATION ============
async function callOllama(messages, systemPrompt, temperature = 0.7) {
  try {
    const requestBody = {
      model: OLLAMA_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages
      ],
      temperature,
      stream: false
    };

    const response = await fetch(`${OLLAMA_BASE_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    const data = await response.json();
    
    if (!data.message || !data.message.content) {
      throw new Error('Invalid response format from Ollama');
    }

    return data.message.content.trim();
  } catch (error) {
    console.error(`❌ Ollama error: ${error.message}`);
    throw error;
  }
}

// ============ FALLBACK RESPONSES (Smart & Contextual) ============
function generateFallbackResponse(userMessage, profile, intent) {
  const name = profile.data.medical.name || 'there';
  const lower = userMessage.toLowerCase();

  if (intent === 'greeting') {
    const greetings = [
      `Hey ${name}! How are you doing today? 💙`,
      `Hi! Great to see you. How's everything?`,
      `Hello! I'm here for you. What's on your mind?`
    ];
    return greetings[Math.floor(Math.random() * greetings.length)];
  }

  if (intent === 'update') {
    if (lower.includes('took') && lower.includes('medi')) {
      return `That's awesome ${name}! Taking your meds on time is huge - you're doing the work. How did you feel after?`;
    }
    if (lower.includes('ate') || lower.includes('meal')) {
      return `Yes! I'm so proud you're keeping up with meals - that nutrition matters so much right now. How's the taste/nausea?`;
    }
    if (lower.includes('exerc') || lower.includes('walk')) {
      return `That's incredible ${name}! Even gentle movement helps your body heal. How did you feel during/after?`;
    }
    return `That's great ${name}! I'm tracking all of this with you. Keep going 💙`;
  }

  // Concern-based responses
  if (lower.includes('pain') || lower.includes('hurt')) {
    return `${name}, I'm sorry you're hurting. If it's severe, please call your oncologist or go to ER - pain management is crucial. Otherwise, what helps you usually?`;
  }
  if (lower.includes('nausea') || lower.includes('vomit')) {
    return `Chemo nausea is rough. Try ginger tea, small frequent meals, cold foods (less smell). Let me know what helps - we can track it.`;
  }
  if (lower.includes('tired') || lower.includes('fatigue')) {
    return `${name}, that fatigue is real and valid. Your body is fighting hard. Rest guilt-free - you're healing. Even 10-min walks can help sometimes.`;
  }
  if (lower.includes('sad') || lower.includes('depressed') || lower.includes('hopeless')) {
    return `${name}, what you're feeling is completely valid. This is hard. Please talk to someone - therapist, friend, or counselor. Crisis support: AASRA 9820466726. You matter. 💙`;
  }
  if (lower.includes('scared') || lower.includes('anxious')) {
    return `Your fears make sense. Try grounding: 5 things you see, 4 you touch, 3 you hear, 2 you smell, 1 you taste. Breathe. I'm here. 💙`;
  }

  return `Hi ${name}, I'm listening. Tell me more about what you're experiencing, and we'll figure this out together. You've got this. 💙`;
}

// ============ MAIN CHAT ENDPOINT ============
app.post('/api/chat', async (req, res) => {
  try {
    const { messages, patientId } = req.body;

    if (!patientId || !messages || messages.length === 0) {
      return res.status(400).json({ error: 'patientId and messages required' });
    }

    const profile = new PatientProfile(patientId);
    const userMessage = messages[messages.length - 1]?.content || messages[messages.length - 1]?.text;
    
    if (!userMessage) {
      return res.status(400).json({ error: 'No message content found' });
    }

    // Analyze intent
    const intent = analyzeMessageIntent(userMessage, profile.getRecentHistory());
    
    console.log(`\n${'='.repeat(60)}`);
    console.log(`👤 ${profile.data.medical.name || 'Patient'} | 💬 "${userMessage}"`);
    console.log(`🎯 Intent: ${intent}`);

    // Build smart context
    const systemPrompt = buildEnrichedContext(profile, userMessage, intent);

    let assistantResponse;

    try {
      // Call Ollama with smart context
      assistantResponse = await callOllama(
        [{ role: 'user', content: userMessage }],
        systemPrompt,
        0.75
      );

      console.log(`✅ AI Response: "${assistantResponse.substring(0, 80)}..."`);

    } catch (ollamaError) {
      console.log(`⚠️  Using intelligent fallback`);
      assistantResponse = generateFallbackResponse(userMessage, profile, intent);
    }

    // Smart tracking based on message content
    const trackingKeywords = {
      medication: /took|medication|medicine|pill/i,
      meal: /ate|meal|breakfast|lunch|dinner|food/i,
      appointment: /appointment|doctor|check.?up|visit/i,
      mood: /feeling|mood|happy|sad|anxious|scared/i
    };

    for (const [type, regex] of Object.entries(trackingKeywords)) {
      if (regex.test(userMessage)) {
        if (type === 'medication' && regex.test(userMessage)) {
          // Extract med name if possible
          const med = profile.data.medications[0];
          if (med && /took|finished|completed/i.test(userMessage)) {
            profile.logMedicationTaken(med.name);
          }
        }
        if (type === 'meal' && /ate|finished|completed|had/i.test(userMessage)) {
          profile.logMealCompleted();
        }
        if (type === 'mood') {
          profile.data.health_metrics.mood_log.push({
            mood: userMessage.substring(0, 50),
            timestamp: new Date().toISOString()
          });
          profile.save();
        }
      }
    }

    // Add follow-ups based on intent
    if (intent === 'concern') {
      profile.addFollowUp('concern_checkin', `Following up on: "${userMessage}"`, 4);
    }
    if (intent === 'update') {
      profile.addFollowUp('positive_reinforcement', 'Keep up the good work!', 48);
    }

    // Store conversation
    profile.addChatMessage('user', userMessage);
    profile.addChatMessage('assistant', assistantResponse);
    profile.data.last_checkin = new Date().toISOString();
    profile.save();

    res.json({
      id: `${Date.now()}`,
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: assistantResponse
        }
      }]
    });

  } catch (error) {
    console.error('❌ Chat error:', error.message);
    res.status(500).json({ 
      error: error.message,
      message: 'You are brave. You are strong. You are not alone. 💙'
    });
  }
});

// ============ PROFILE MANAGEMENT ============
app.post('/api/patient-profile', (req, res) => {
  const { patientId, medical, family_contacts } = req.body;
  const profile = new PatientProfile(patientId);

  profile.data.medical = { ...profile.data.medical, ...medical };
  profile.data.family_contacts = family_contacts || [];
  profile.save();

  console.log(`📝 Profile: ${medical.name}`);
  res.json({ success: true, message: 'Profile saved', profile: profile.data });
});

app.get('/api/patient-profile/:patientId', (req, res) => {
  const profile = new PatientProfile(req.params.patientId);
  res.json(profile.data);
});

// ============ MEDICATIONS ============
app.post('/api/medications', (req, res) => {
  const { patientId, medications } = req.body;
  const profile = new PatientProfile(patientId);

  profile.data.medications = medications.map(med => ({
    name: med.name,
    dosage: med.dosage,
    frequency: med.frequency,
    times: med.times || [],
    side_effects: med.sideEffects || [],
    started_date: med.startDate,
    refill_date: med.refillDate,
    notes: med.notes || '',
    taken_today: []
  }));

  profile.save();
  console.log(`💊 Meds: ${medications.map(m => m.name).join(', ')}`);
  
  res.json({ success: true, message: 'Medications tracked', medications: profile.data.medications });
});

// ============ DIET PLAN ============
app.post('/api/diet-plan', (req, res) => {
  const { patientId, plan } = req.body;
  const profile = new PatientProfile(patientId);

  profile.data.diet_plan = { ...plan, created_at: new Date().toISOString() };
  profile.save();

  console.log(`🍎 Diet plan saved`);
  res.json({ success: true, message: 'Diet plan saved', diet_plan: profile.data.diet_plan });
});

// ============ APPOINTMENTS ============
app.post('/api/appointments', (req, res) => {
  const { patientId, appointments } = req.body;
  const profile = new PatientProfile(patientId);

  profile.data.appointments = appointments;
  profile.save();

  console.log(`📅 Appointments saved`);
  res.json({ success: true, appointments: profile.data.appointments });
});

// ============ ADHERENCE SUMMARY ============
app.get('/api/adherence-summary/:patientId', (req, res) => {
  const profile = new PatientProfile(req.params.patientId);
  
  res.json({
    medications: profile.data.medications.map(m => ({
      name: m.name,
      taken_today: m.taken_today ? m.taken_today.length : 0,
      total_needed: m.times ? m.times.length : 0
    })),
    diet: {
      meals_today: profile.data.diet_adherence[0]?.meals_completed || 0,
      target: 3
    },
    upcoming_appointments: profile.data.appointments.filter(a => new Date(a.date) > new Date()),
    follow_ups: profile.data.follow_ups_pending.filter(f => !f.completed)
  });
});

// ============ SERVER ============
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`🏥 OncoAssist v3 STARTED (Intelligent Mode)`);
  console.log(`${'='.repeat(60)}`);
  console.log(`📍 Backend: http://localhost:${PORT}`);
  console.log(`🤖 Ollama: ${OLLAMA_BASE_URL}`);
  console.log(`📦 Model: ${OLLAMA_MODEL}`);
  console.log(`\n✨ With follow-ups, tracking & personalized care 💙\n`);
});

module.exports = app;