# Oncoassist (ocno)

Small local Node.js app for experimenting with patient chat and data.

## Overview

This repository contains a minimal app with `server.js`, a `package.json`, and sample patient JSON files in the `data/` folder.

## Quick start

1. Install dependencies:

   npm install

2. Start the server:

   node server.js

3. Example API call (POST JSON to chat endpoint):

   curl -X POST http://localhost:3001/api/chat -H "Content-Type: application/json" -d '{"patientId":"patient001","messages":[{"content":"hi"}]}'

Replace `patient001` with an actual file in the `data/` folder.

## Files

- `server.js` — app entrypoint
- `package.json` — project metadata
- `data/` — sample patient JSON files

## Contributing

See `CONTRIBUTING.md` for guidelines on issues and pull requests.

## License

This project is licensed under the MIT License — see `LICENSE`.
