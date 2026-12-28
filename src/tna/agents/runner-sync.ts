/**
 * 接入的机器与常开的那台之间来回同步工作区。
 *
 * 两边各有一份独立的裸仓库，里面是一条提交链：每个提交就是某一刻工作区的全部内容
 * （和审阅看到的是同一种快照：被忽略的文件不在里面，装好的依赖各用各的）。
 * 传的是 git bundle，只带对方没有的那部分；对方丢了记录就从头给一份。
 */
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TnaError } from "../db.ts";
import { hostGit } from "../orchestrator/workspace-git.ts";

/** 一次同步最多传这么多 */
export const MAX_BUNDLE_BYTES = 48 * 1024 * 1024;
/** 历史是流式下载的，不进内存；这个上限只是不让一个仓库把那台机器的盘占满 */
export const MAX_HISTORY_BYTES = 2 * 1024 * 1024 * 1024;
export const SHA = /^[0-9a-f]{40,64}$/;
/** 内容相同、父提交相同就是同一个提交：重发不会多出一个 */
const EPOCH = { GIT_AUTHOR_NAME: "TNA", GIT_AUTHOR_EMAIL: "tna@localhost", GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_NAME: "TNA", GIT_COMMITTER_EMAIL: "tna@localhost", GIT_COMMITTER_DATE: "@0 +0000" };

/** 开头不是 bundle 的不碰：git fetch 遇到 `gitdir: …` 这样的文件会跟过去，取的就成了这台机器上另一个仓库 */
function onlyBundle(file: string): void {
	const head = Buffer.alloc(16);
	const fd = openSync(file, "r");
	try {
		readSync(fd, head, 0, 16, 0);
	} finally {
		closeSync(fd);
	}
	if (!/^# v[23] git bundle\n$/.test(head.toString("latin1"))) throw new TnaError("invalid_input", "同步的内容不是 git bundle");
}

export class SyncRepo {
	readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	async #run(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
		return hostGit(args, this.dir, this.dir, { GIT_DIR: this.dir, ...env });
	}

	async #git(args: string[], env: Record<string, string> = {}): Promise<string> {
		const r = await this.#run(args, env);
		if (r.code !== 0) throw new TnaError("unavailable", `git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""} 失败：${r.stderr.trim().slice(-300)}`);
		return r.stdout.trim();
	}

	async ensure(): Promise<this> {
		if (existsSync(join(this.dir, "HEAD"))) return this;
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const r = await hostGit(["init", "--bare", "--quiet", "--template=", "-b", "main", this.dir], this.dir, this.dir);
		if (r.code !== 0) throw new TnaError("unavailable", `建不出同步用的仓库：${r.stderr.trim().slice(-300)}`);
		return this;
	}

	async has(commit: string | undefined): Promise<boolean> {
		return commit !== undefined && SHA.test(commit) && existsSync(join(this.dir, "HEAD")) && (await this.#run(["cat-file", "-e", `${commit}^{commit}`])).code === 0;
	}

	/** 把一份内容接在 parent 后面；没有 parent 就是一条新链的开头 */
	async wrap(tree: string, parent?: string): Promise<string> {
		const commit = await this.#git(["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "tna sync"], EPOCH);
		await this.#git(["update-ref", "refs/tna/head", commit]);
		return commit;
	}

	/** have：对方已经有的那个提交，只带它之后的 */
	async bundle(commit: string, have?: string): Promise<Buffer> {
		const file = join(this.dir, `out-${randomBytes(6).toString("hex")}.bundle`);
		try {
			await this.#git(["update-ref", "refs/tna/out", commit]);
			await this.#git(["bundle", "create", "--quiet", file, "refs/tna/out", ...(have ? [`^${have}`] : [])]);
			const { size } = statSync(file);
			if (size > MAX_BUNDLE_BYTES) throw new TnaError("unavailable", `工作区有 ${Math.ceil(size / 1024 / 1024)} MB，超过接入的机器一次能同步的 ${MAX_BUNDLE_BYTES / 1024 / 1024} MB`);
			return readFileSync(file);
		} finally {
			rmSync(file, { force: true });
		}
	}

	/** 存一份完整的到 file，不依赖对方手里有什么：交不回去的改动靠它留着 */
	async save(commit: string, file: string): Promise<void> {
		await this.#git(["update-ref", "refs/tna/out", commit]);
		await this.#git(["bundle", "create", "--quiet", `${file}.tmp`, "refs/tna/out"]);
		renameSync(`${file}.tmp`, file);
	}

	/** 收下对方给的提交。base 给了就必须是它的父提交，而且这边得有。bundle 可以是一个文件的路径 */
	async accept(bundle: Buffer | string, commit: string, base?: string): Promise<void> {
		if (!SHA.test(commit) || (base !== undefined && !SHA.test(base))) throw new TnaError("invalid_input", "提交 id 不合法");
		const given = typeof bundle === "string";
		if ((given ? statSync(bundle).size : bundle.length) > MAX_BUNDLE_BYTES) throw new TnaError("invalid_input", "同步的内容过大");
		const file = given ? bundle : join(this.dir, `in-${randomBytes(6).toString("hex")}.bundle`);
		try {
			if (!given) writeFileSync(file, bundle, { mode: 0o600 });
			onlyBundle(file);
			// 树里带 .git、.. 的条目由 checkout 里的 read-tree 拒掉。fsckObjects 只是多一层：不少版本的 git 从 bundle 取对象时不理它
			await this.#git(["-c", "fetch.fsckObjects=true", "-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--", file, "+refs/tna/out:refs/tna/in"]);
			if (await this.#git(["rev-parse", "refs/tna/in"]) !== commit) throw new TnaError("invalid_input", "同步的内容和报上来的提交对不上");
			const parents = (await this.#git(["rev-list", "--parents", "-n", "1", commit])).split(" ").slice(1);
			if (parents.length > 1 || (base === undefined ? parents.length > 0 : parents[0] !== base)) throw new TnaError("invalid_input", "同步的内容接不上这边的记录");
			await this.#git(["update-ref", "refs/tna/head", commit]);
		} finally {
			if (!given) rmSync(file, { force: true });
		}
	}

	/** 借用另一个仓库里的对象（这台机器上按仓库留的历史），不拷贝 */
	borrow(other: SyncRepo): void {
		writeFileSync(join(this.dir, "objects/info/alternates"), `${join(other.dir, "objects")}\n`);
	}

	/** 最近收下的几个起点提交：告诉对方「这些我有」，它只给之后的 */
	async tips(max = 32): Promise<string[]> {
		return (await this.#git(["for-each-ref", "--sort=-committerdate", `--count=${max}`, "--format=%(objectname)", "refs/tna/base/"])).split("\n").filter((line) => SHA.test(line));
	}

	/**
	 * 收下对方给的起点提交连同历史（WorkspaceGit.baseBundle 做的那种）。
	 * 不逐个查对象：老仓库的历史里常有 fsck 不认的旧格式。检出时 git 自己会拒掉 .git、.. 这类路径。
	 */
	async receive(file: string, commit: string): Promise<void> {
		if (!SHA.test(commit)) throw new TnaError("invalid_input", "提交 id 不合法");
		onlyBundle(file);
		await this.#git(["-c", "gc.auto=0", "fetch", "--quiet", "--no-tags", "--", file, `+refs/tna/base:refs/tna/base/${commit}`]);
		if (await this.#git(["rev-parse", `refs/tna/base/${commit}`]) !== commit) throw new TnaError("invalid_input", "同步的内容和报上来的提交对不上");
	}

	/** 工作区已经在了，起点换了（那台换过起点，或者上次没拿到历史）：HEAD 挪到 main 指的提交上，文件不动 */
	async rehead(workspace: string): Promise<void> {
		const head = await this.#git(["rev-parse", "refs/heads/main"]);
		for (const args of [["fetch", "--quiet", "--no-tags", "--", this.dir, "refs/heads/main"], ["reset", "--quiet", "--mixed", head]]) {
			const r = await hostGit(args, workspace, this.dir);
			if (r.code !== 0) throw new TnaError("unavailable", `git ${args[0]} 失败：${r.stderr.trim().slice(-300)}`);
		}
	}

	/** 新工作区从这里 clone 时落在哪个提交上 */
	async point(commit: string): Promise<void> {
		await this.#git(["update-ref", "refs/heads/main", commit]);
	}

	/**
	 * 把工作区换成 commit 的内容。被忽略的文件不动；别的文件多了删、少了补、不一样就覆盖。
	 * from：工作区上一次同步时的提交，只用来认出「被忽略但本来就在里面」的文件。
	 */
	async checkout(workspace: string, commit: string, from?: string): Promise<void> {
		const index = join(this.dir, `index-${randomBytes(6).toString("hex")}`);
		const env = { GIT_WORK_TREE: workspace, GIT_INDEX_FILE: index };
		try {
			if (await this.has(from)) await this.#git(["read-tree", from!], env);
			await this.#git(["add", "-A"], env);
			await this.#git(["read-tree", "--reset", "-u", commit], env);
		} finally {
			rmSync(index, { force: true });
			rmSync(`${index}.lock`, { force: true });
		}
	}
}
