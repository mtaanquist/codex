// Temporary: starts a new library again and again, and reports one that does not finish.
import { execSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { _electron } from '@playwright/test';
const end = Date.now() + Number(process.argv[2]) * 1000;
let runs = 0, bad = 0;
const slow = [];
while (Date.now() < end && bad < 4) {
	runs++;
	const data = mkdtempSync(join(tmpdir(), 'codex-repeat-'));
	const app = await _electron.launch({
		executablePath: resolve(process.env.CODEX_APP),
		args: [`--user-data-dir=${data}`, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])]
	});
	const page = await app.firstWindow();
	console.log('window');
	const t = Date.now();
	try {
		await page.getByRole('button', { name: 'Write on this computer' }).click({ timeout: 75_000 });
		await page.locator('html[data-hydrated="true"]').waitFor({ state: 'attached', timeout: 75_000 });
		slow.push(Date.now() - t);
		await app.close();
	} catch (error) {
		bad++;
		console.log(`RUN ${runs} FAILED`, String(error).split('\n')[0]);
		console.log('PAGE', page.url(), await page.locator('body').innerText({ timeout: 3000 }).catch(String));
		const log = join(data, 'codex.log');
		console.log('LOG', existsSync(log) ? readFileSync(log, 'utf8').slice(-4000) : 'none');
		console.log('FILES', readdirSync(data).join(' '), '|', existsSync(join(data, 'library')) ? readdirSync(join(data, 'library')).join(' ') : '');
		for (const _ of [1, 2]) {
			if (process.platform === 'win32')
				console.log(execSync(`powershell -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'Codex*' } | ForEach-Object { '{0} parent {1} cpu {2} {3}' -f $_.ProcessId, $_.ParentProcessId, (($_.UserModeTime + $_.KernelModeTime)/1e7), $_.CommandLine }"`, { encoding: 'utf8' }));
			await new Promise((r) => setTimeout(r, 3000));
		}
		app.process().kill('SIGKILL');
		await new Promise((r) => setTimeout(r, 2000));
	}
	try { rmSync(data, { recursive: true, force: true, maxRetries: 5 }); } catch (e) { console.log('left', String(e)); }
}
slow.sort((a, b) => a - b);
console.log(`${runs} runs, ${bad} failed, ms ${slow[0]} median ${slow[slow.length >> 1]} max ${slow.at(-1)}`);
process.exit(bad ? 1 : 0);
