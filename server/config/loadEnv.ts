import dotenv from 'dotenv';

// Load local overrides (.env.local) before .env so local templates created alongside
// .env.example apply automatically to Express backend routes without overriding shell env vars.
dotenv.config({
  path: ['.env.local', '.env'],
  quiet: true,
});
