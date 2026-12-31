/**
 * 豁免封顶。「目标在本机」「这是演练」判错的后果只能是少一次确认，不能是直接放行：
 * 靠豁免才没算作不可逆的命令，风险最低 R1，闸最低交给过滤 agent。
 *
 * 做法是把豁免关掉再判一遍：关掉就会命中的，就是靠豁免过的。这样不用在每条规则里各记一笔。
 */
let off = false;
let used = false;

/** 用一次豁免：记下用过；豁免关着时一律不给 */
export function waive(grounds: () => boolean): boolean {
	if (off || !grounds()) return false;
	used = true;
	return true;
}

/** 正常判一遍，回答过程中有没有用到豁免 */
export function noting<T>(run: () => T): { value: T; waived: boolean } {
	const before = used;
	used = false;
	try {
		const value = run();
		return { value, waived: used };
	} finally {
		used = before;
	}
}

/** 不给任何豁免地判一遍 */
export function strictly<T>(run: () => T): T {
	const before = off;
	off = true;
	try {
		return run();
	} finally {
		off = before;
	}
}
