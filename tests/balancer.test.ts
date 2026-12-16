import { ConsultBalancer } from "../src/consult-balancer.ts";
import type { ConsultantName } from "../src/contracts.ts";
import { assertEq, test } from "./harness.ts";

const NAMES: readonly ConsultantName[] = ["claude", "codex", "pi"];

function balancer(overrides: {
	enabled?: Partial<Record<ConsultantName, boolean>>;
	load?: Partial<Record<ConsultantName, number>>;
	unservable?: ConsultantName[];
} = {}): ConsultBalancer {
	return new ConsultBalancer({
		names: NAMES,
		enabled: (name) => overrides.enabled?.[name] ?? true,
		load: (name) => overrides.load?.[name] ?? 0,
		unservable: () => new Set(overrides.unservable ?? []),
	});
}

test("balancer: least load wins", () => {
	const b = balancer({ load: { claude: 2, codex: 0, pi: 1 } });
	assertEq(b.rank()[0], "codex");
});

test("balancer: zero-load ties rotate in declaration order", () => {
	const b = balancer();
	const picked: ConsultantName[] = [];
	for (let i = 0; i < 4; i += 1) {
		const choice = b.rank()[0];
		picked.push(choice);
		b.assign([choice]);
	}
	assertEq(JSON.stringify(picked), JSON.stringify(["claude", "codex", "pi", "claude"]));
});

test("balancer: servable outranks unservable even at higher load", () => {
	const b = balancer({ load: { claude: 5, codex: 0, pi: 0 }, unservable: ["codex", "pi"] });
	assertEq(b.rank()[0], "claude");
});

test("balancer: disabled consultants are excluded", () => {
	const b = balancer({ enabled: { claude: false, codex: false } });
	assertEq(JSON.stringify(b.rank()), JSON.stringify(["pi"]));
});

test("balancer: equal keys fall back to declaration order", () => {
	const b = balancer({ load: { claude: 1, codex: 1, pi: 1 } });
	assertEq(JSON.stringify(b.rank()), JSON.stringify(["claude", "codex", "pi"]));
});

test("balancer: top two are distinct", () => {
	const b = balancer({ load: { claude: 0, codex: 0, pi: 0 } });
	const top = b.rank().slice(0, 2);
	assertEq(new Set(top).size, 2);
});
