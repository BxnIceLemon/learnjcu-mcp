#!/usr/bin/env node
// Signs in to LearnJCU, or --service mystudent|studentfirst: `node src/login.js`
// (or `npm run login`). Tries a silent refresh first, then signs in with the
// account's saved username and password, asking for them if needed.
import { runLoginCli } from './login-cli.js';

process.exitCode = await runLoginCli('learnjcu');
