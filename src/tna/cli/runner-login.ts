/**
 * `tna runner` 自己的凭证，和 `tna login` 的那份分开放。
 *
 * runner 和它起的 agent 是同一个系统用户，挡不住 agent 存心去读磁盘上的文件，所以这份凭证只能领活和交活：
 * 拿到它也批准不了、验收不了。一台电脑一份，它就是这台机器在那边的身份。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ApiError, checkUrl, Client, type Remote } from "./client.ts";
import type { Home } from "./home.ts";
import { pairLogin } from "./login.ts";

export const runnerDir = (home: Home): string => join(home.dir, "runner");
const file = (home: Home): string => join(runnerDir(home), "login.json");

export function runnerLogin(home: Home): Remote | undefined {
	if (!existsSync(file(home))) return undefined;
	const remote = JSON.parse(readFileSync(file(home), "utf8")) as Remote;
	return { ...remote, url: checkUrl(remote.url) };
}

function save(home: Home, remote: Remote): Remote {
	mkdirSync(dirname(file(home)), { recursive: true, mode: 0o700 });
	const temp = `${file(home)}.${process.pid}`;
	writeFileSync(temp, JSON.stringify(remote), { mode: 0o600 });
	chmodSync(temp, 0o600);
	renameSync(temp, file(home));
	return remote;
}

export const forgetRunnerLogin = (home: Home): void => rmSync(file(home), { force: true });

const label = (machine: string): string => `${machine.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 48)} · runner`;

/** 只接活、不登录：这台电脑上从头到尾没有能批准的凭证 */
export const pairRunner = async (home: Home, url: string, code: string, machine: string): Promise<Remote> => {
	const { sessions: _, ...remote } = await pairLogin(url, code, label(machine), "runner");
	return save(home, remote);
};

/** 已经登录：拿登录换一份 */
export async function enrollRunner(home: Home, client: Client, machine: string): Promise<Remote> {
	const { credential } = await client.json("POST", "/runners/enroll", { body: { name: label(machine) } }) as { credential: string };
	return save(home, { url: client.target.url, kind: "bearer", credential });
}

export const runnerClient = (home: Home, remote: Remote): Client => new Client({ url: remote.url, where: "team", remote }, home);

/** 不再接活：从那边的名单里拿掉，凭证作废。false = 那边本来就不认它了 */
export async function leaveRunner(home: Home, remote: Remote): Promise<boolean> {
	try {
		return ((await runnerClient(home, remote).json("POST", "/runners/leave", { signal: AbortSignal.timeout(15_000) })) as { left: boolean }).left;
	} catch (err) {
		if (err instanceof ApiError && err.status === 401) return false;
		throw err;
	}
}
