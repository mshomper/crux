// Test helper: writes a JSON file the atomic way, and dies (killed, no clean-up) after the temp file is written and before it replaces
// the real one. usage: node kill-mid-write.mjs <file>
import { writeJsonAtomic } from '../../lib/safe-json.mjs';

writeJsonAtomic(process.argv[2], { changed: 'new value, never fully written' }, { onTmpWritten: () => process.kill(process.pid, 'SIGKILL') });
console.log('survived: the write was not interrupted');   // never reached
