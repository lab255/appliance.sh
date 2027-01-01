import { writeFileSync } from 'fs';
import { join } from 'path';
import { applianceFileSchema } from '../src/models/appliance-file';

// Writes what is committed: the JSON Schema of `appliance.json`. Run it with
// `pnpm --filter @appliance.sh/sdk run schema` after a change to the models.
const file = join(__dirname, '../schema/appliance.json');
writeFileSync(file, `${JSON.stringify(applianceFileSchema(), null, 2)}\n`);
console.log(`Wrote ${file}`);
