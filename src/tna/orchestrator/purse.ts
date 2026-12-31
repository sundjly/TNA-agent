/**
 * 同一个任务的几路模型调用（独立验证、不可逆复核、判提问撤不撤得回）共用一份余额（技术方案 §4.4）：
 * 放行之前，把还没结账的也算进去，免得各自看到同一份余额、一起花超。没见过价钱的调用在途时，别的先等它结账。
 */
import type { BudgetDimension } from "../task/service.ts";
import type { Usage } from "../types.ts";

/** 放行：调用结束（花费已经记账）之后要叫一声。undefined = 不许花 */
export type Admit = () => Promise<(() => void) | undefined>;
type Cost = Pick<Usage, "costUsd" | "activeMs">;
/** 每一路见过的最贵的一次；进程里共用，第一次之后就能放心并行 */
export type Prices = Map<string, Cost>;

/** 在途的调用，进程里共用；按任务分开算 */
export class Flights {
	readonly open: { owner: string; kind: string }[] = [];
	readonly waiting = new Set<() => void>();
}

export class Purse {
	/** 因为哪几项超了而拒绝过；空 = 没拒绝过 */
	short: BudgetDimension[] = [];
	#exceeded: (reserved: Cost) => BudgetDimension[];
	#prices: Prices;
	#flights: Flights;
	#owner: string;

	constructor(exceeded: (reserved: Cost) => BudgetDimension[], prices: Prices, flights = new Flights(), owner = "") {
		this.#exceeded = exceeded;
		this.#prices = prices;
		this.#flights = flights;
		this.#owner = owner;
	}

	admit(kind: string, signal: AbortSignal): Admit {
		return async () => {
			for (;;) {
				if (signal.aborted) return undefined;
				const spent = this.#exceeded({ costUsd: 0, activeMs: 0 });
				if (spent.length > 0) {
					this.short = spent;
					return undefined;
				}
				if (this.#fits()) break;
				await this.#change(signal);
			}
			const flight = { owner: this.#owner, kind };
			this.#flights.open.push(flight);
			let open = true;
			return () => {
				if (!open) return;
				open = false;
				this.#flights.open.splice(this.#flights.open.indexOf(flight), 1);
				for (const wake of [...this.#flights.waiting]) wake();
			};
		};
	}

	meter(kind: string, meter: (usage: Usage) => void): (usage: Usage) => void {
		return (usage) => {
			const seen = this.#prices.get(kind);
			this.#prices.set(kind, { costUsd: Math.max(seen?.costUsd ?? 0, usage.costUsd), activeMs: Math.max(seen?.activeMs ?? 0, usage.activeMs) });
			meter(usage);
		};
	}

	/** 在途的都按最贵的一次结账，还有没有余额 */
	#fits(): boolean {
		const reserved = { costUsd: 0, activeMs: 0 };
		for (const { owner, kind } of this.#flights.open) {
			if (owner !== this.#owner) continue;
			const price = this.#prices.get(kind);
			if (!price) return false;
			reserved.costUsd += price.costUsd;
			reserved.activeMs += price.activeMs;
		}
		return this.#exceeded(reserved).length === 0;
	}

	#change(signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			const wake = () => {
				this.#flights.waiting.delete(wake);
				signal.removeEventListener("abort", wake);
				resolve();
			};
			this.#flights.waiting.add(wake);
			signal.addEventListener("abort", wake, { once: true });
		});
	}
}
