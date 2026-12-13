#!/usr/bin/env python3
"""pi-consult validation runner: OOP/removal lint, link guard, unit suite.

The extension's Node files run one job each through the shared test kit, so
every file gets a process and a scratch tree of its own and the pool never
starts more jobs than this host has processors. A file writes its own counts
down; a file that declared nothing has not reported a suite, and fails.

A case this host cannot exercise is a skip, never a failure: the harness
records it in the file's report, and this runner prints it in its own list.
Every scratch tree this run allocates is removed on the way out, whether a
file passed or failed; a tree the kit still owns for a process it cannot
account for is kept, and the run fails rather than destroying that evidence.

Exit codes: 0 every step passed and no case failed; 1 the kit, a step, a case
or a cleanup did; 2 the suite's own prerequisite is blocked on this host.
"""

import json
import os
import shlex
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(REPO, "tests"))

from kit import verify  # noqa: E402

# What this gate runs must be the kit its owner published, decided before any
# module of it - or of the suite that uses it - is imported.
verify.verify(os.path.join(REPO, "tests", "kit"))

from kit import configuration  # noqa: E402
from kit import manifest
from kit import pool as scheduler
from kit import process as supervisor
from kit import result
from kit import typescript

SUITE = os.path.join(REPO, "tests")
MANIFEST = "manifest.txt"


class Step:
    """One named step of the gate, and the outcomes its jobs reported."""

    def __init__(self, name):
        self.name = name
        self.asked = ()
        self.ran = 0
        self.passed = 0
        self.failed = []
        self.skipped = []
        self.problems = []
        self.returncode = 0
        self.output = ""
        self.total = None
        self.partial = False

    @property
    def blocked(self):
        """Whether any case this step reported is a blocked prerequisite."""
        return any(entry.kind == result.BLOCKED for entry in self.skipped)

    def plan(self, pool, settings):
        """The batches of jobs this step submits, in order."""
        return (self.jobs(settings),)

    def read(self, outcomes):
        """Read every outcome, in job order, into this step's counts."""
        outcomes = tuple(outcomes)
        self.output = "".join(self._shown(outcome) for outcome in outcomes)
        self.returncode = next(
            (outcome.returncode or 1 for outcome in outcomes if outcome.failed),
            0)
        for outcome in outcomes:
            if outcome.error:
                self.problems.append(
                    "%s: %s" % (outcome.job.name, outcome.error))

    @property
    def ok(self):
        """Whether this step found nothing to report."""
        return (self.returncode == 0 and not self.failed
                and not self.problems)

    def render(self):
        """Print this step's commands and output, then its verdict."""
        print("== %s ==" % (self.name,))
        if self.output:
            sys.stdout.write(self.output)
        for note in self.problems:
            print("  problem: %s" % (note,))
        verdict = "ok" if self.ok else "FAILED"
        if self.ok and self.blocked:
            verdict = "blocked"
        elif not self.ok and self.returncode:
            verdict = "FAILED (%s)" % (self.returncode,)
        print("%s: %s" % (self.name, verdict))

    def _shown(self, outcome):
        """One job's command, then what it printed."""
        return "command: %s\n%s" % (
            shlex.join(outcome.job.command), self._log(outcome))

    @staticmethod
    def _log(outcome):
        """A job's own output, and what the pool had to say about it."""
        text = ""
        if outcome.log_path:
            try:
                with open(outcome.log_path, encoding="utf-8",
                          errors="replace") as handle:
                    text = handle.read()
            except OSError:
                text = ""
        if outcome.error:
            text += "%s: %s\n" % (outcome.job.name, outcome.error)
        return text if not text or text.endswith("\n") else text + "\n"


class CommandStep(Step):
    """One command of this repository's own checks, in a job of its own."""

    def __init__(self, name, command):
        super().__init__(name)
        self.command = tuple(command)

    def jobs(self, settings):
        """The one job this command runs."""
        return (result.Job(index=0, name=self.name, command=self.command,
                           cwd=REPO, timeout_seconds=settings.timeout),)


class TypeScriptStep(Step):
    """The extension's Node files, one job each, after one decision.

    A suite-level prerequisite is asked once, before any file is submitted:
    a host that cannot run the suite reports that once, not once per file.
    The manifest names every TypeScript file in the directory, helpers
    included, so the tree check can see one that is not a suite; only the
    *.test.ts entries are jobs.
    """

    HELPERS = frozenset(("harness.ts", "consult-fixture.ts"))

    def suite_names(self):
        """Every declared suite, after the tree check names every source."""
        declared = manifest.load(
            os.path.join(SUITE, MANIFEST), SUITE, ".ts")
        suites = tuple(name for name in declared
                       if name.endswith(typescript.SUFFIX))
        helpers = set(declared) - set(suites)
        if helpers != self.HELPERS:
            raise manifest.ManifestError(
                "unexpected helper inventory: %r" % (sorted(helpers),))
        if not suites:
            raise manifest.ManifestError("no TypeScript suites declared")
        return suites

    def plan(self, pool, settings):
        names = self.suite_names()
        suite = typescript.TypeScriptSuite(
            REPO, os.path.join(SUITE, "harness.ts"), settings.timeout)
        self.asked = tuple(pool.run((suite.preflight_job(),)))
        reason = self._refusal(self.asked[0])
        if reason:
            self.ran = 1
            self.skipped.append(result.Skipped(
                name=self.name, reason=reason,
                kind=result.BLOCKED, executed=True))
            return ()
        return (suite.jobs(names),)

    def read(self, outcomes):
        super().read(outcomes)
        files = tuple(outcome for outcome in outcomes
                      if outcome.job.kind == result.TYPESCRIPT)
        measured = []
        for outcome in files:
            try:
                parsed = result.read_result(outcome)
            except ValueError as error:
                self.problems.append("%s: %s" % (outcome.job.name, error))
                continue
            measured.append(parsed)
            # A valid case failure exits 1 and a clean file exits 0; a
            # document and an exit status that disagree are a worker defect.
            expected = 1 if parsed.failed else 0
            if outcome.returncode != expected:
                self.problems.append("%s: exit %s, expected %s" % (
                    outcome.job.name, outcome.returncode, expected))
        if measured:
            self.total = result.combine(measured)
            self.ran = self.total.ran
            self.passed = self.total.passed
            self.failed.extend(self.total.failed)
            self.skipped.extend(self.total.skipped)
        if len(measured) != len(files):
            self.partial = True
            self.problems.append(
                "partial suite: %d of %d file reports validated"
                % (len(measured), len(files)))
        if files and self.ran == 0:
            self.problems.append("no test cases executed")

    @staticmethod
    def _refusal(outcome):
        """Why this host may not run the suite, or "" when it may."""
        if outcome.failed:
            raise ValueError("%s did not answer: %s" % (
                outcome.job.name, outcome.error or outcome.returncode))
        return typescript.read_preflight(outcome)


class Gate:
    """One validation run: every step's jobs, then the report it writes."""

    def __init__(self, steps, pool, settings, invocation):
        self.steps = tuple(steps)
        self.pool = pool
        self.settings = settings
        self.invocation = invocation

    def run(self):
        """Run every step and report it; the run's exit status."""
        for step in self.steps:
            self._measure(step)
        return report(self.steps, self.invocation)

    def _measure(self, step):
        """Plan, run, read, release and print one step."""
        outcomes = []
        try:
            for batch in step.plan(self.pool, self.settings):
                outcomes.extend(self.pool.run(batch))
        except (ValueError, OSError, typescript.NodeUnavailable) as error:
            step.problems.append("%s: %s" % (type(error).__name__, error))
        finally:
            produced = list(step.asked) + outcomes
            try:
                step.read(produced)
            finally:
                self._release(step, produced)
        step.render()

    def _release(self, step, outcomes):
        """Remove one job's scratch tree; a refusal is this step's problem."""
        for outcome in outcomes:
            try:
                self.pool.process.cleanup(outcome)
            except (OSError, ValueError) as error:
                step.problems.append(
                    "%s: cleanup: %s" % (outcome.job.name, error))


def report(steps, invocation):
    """Print every step's total, each failed case by name, and each skip."""
    ran = sum(step.ran for step in steps)
    passed = sum(step.passed for step in steps)
    failed = [(step, name) for step in steps for name in step.failed]
    skipped = [(step, entry) for step in steps for entry in step.skipped]
    problems = [(step, note) for step in steps for note in step.problems]
    partial = any(step.partial for step in steps)
    print("== validation report ==")
    print("command: " + invocation)
    print("tests: %d ran, %d passed, %d failed%s"
          % (ran, passed, len(failed), " (partial)" if partial else ""))
    for step, name in failed:
        print("  - %s: %s" % (step.name, name))
    print("skipped: %d%s" % (len(skipped), " - " if skipped else ""))
    for step, entry in skipped:
        print("  - %s: [%s] %s - %s"
              % (step.name, entry.kind, entry.name, entry.reason))
    for step, note in problems:
        print("  problem: %s: %s" % (step.name, note))
    for step in steps:
        if step.total is not None:
            print("pi-ts-summary " + json.dumps(step.total.document()))
    failed_steps = [step for step in steps if not step.ok]
    blocked_steps = [step for step in steps if step.ok and step.blocked]
    passed_steps = len(steps) - len(failed_steps) - len(blocked_steps)
    print("steps: %d passed, %d failed, %d blocked of %d"
          % (passed_steps, len(failed_steps), len(blocked_steps), len(steps)))
    if failed_steps:
        return 1
    if blocked_steps:
        return 2
    return 0


def main():
    """Run this repository's gate and say whether it passed."""
    settings = configuration.Configuration.from_environment()
    invocation = shlex.join([sys.executable] + sys.argv)
    parent = os.environ.get("TMPDIR") or os.path.expanduser("~/.tmp")
    os.makedirs(parent, exist_ok=True)
    root = tempfile.mkdtemp(prefix="pi-consult-gate-", dir=parent)
    process = supervisor.Process(root, settings=settings)
    pool = scheduler.TestPool(process=process, settings=settings)
    python = sys.executable
    steps = [
        CommandStep("OOP + removal lint", [python, "tests/oop_lint.py"]),
        CommandStep("link guard", [python, "tests/link_guard.py"]),
        TypeScriptStep("extension tests (TS)"),
    ]
    status = 1
    try:
        status = Gate(steps, pool, settings, invocation).run()
    finally:
        # The kit removes each job's tree; anything still here is evidence it
        # kept for a process nobody could account for, never rubbish.
        try:
            os.rmdir(root)
        except OSError as error:
            print("scratch retained: %s: %s" % (root, error), file=sys.stderr)
            status = 1
    if status == 0:
        print()
        print("every step passed on this host")
    elif status == 1:
        print()
        print("validation failed")
    else:
        print()
        print("validation incomplete: the suite prerequisite is blocked")
    return status


if __name__ == "__main__":
    sys.exit(main())
