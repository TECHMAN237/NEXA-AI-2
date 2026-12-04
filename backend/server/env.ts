import dotenv from 'dotenv';

// Loads a local .env file (if one exists) before any other module reads process.env.
// Must stay the FIRST import of server.ts. In hosted environments the variables come from
// the platform and this is a no-op. `.env` files are git-ignored and never committed.
dotenv.config({ quiet: true });
