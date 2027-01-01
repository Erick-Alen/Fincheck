import 'dotenv/config';

// Populate a deterministic offline test secret before AppModule/env.ts validates
// environment variables during local or CI eval execution.
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'fincheck-eval-secret';
}
