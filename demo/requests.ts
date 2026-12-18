/** `npm run requests`: print every request this server can send, to check them in Jobber's GraphiQL. */
import { DISCONNECT, READS, WRITES } from '../src/jobber/documents';

export async function run(): Promise<void> {
  console.log([...Object.values(READS), ...Object.values(WRITES), DISCONNECT].join('\n\n'));
}
