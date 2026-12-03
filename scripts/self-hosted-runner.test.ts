import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyHostLimits, DEFAULT_LOCK_PORT, MAX_RUNS_LIMIT, maxRuns, ticketPorts } from "./check.ts";
import { sha256, withTempDir, withTempDirSync, writeFiles, writeStub } from "./ci-workflow.test-helpers.ts";

const script = fileURLToPath(new URL("./self-hosted-runner/run.sh", import.meta.url));
const jobStarted = fileURLToPath(new URL("./self-hosted-runner/job-started.sh", import.meta.url));
const hookHarness = fileURLToPath(new URL("./self-hosted-runner/hook-test-harness.sh", import.meta.url));
const promoteScript = fileURLToPath(new URL("./self-hosted-runner/build-cache-promote.sh", import.meta.url));
const bashBin = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
const sleepBin = spawnSync("bash", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
const shortHost = spawnSync("hostname", ["-s"], { encoding: "utf8" }).stdout.trim();

const runnerRun = /^docker run (?:--cpuset-cpus \S+ )?(?:--cgroup-parent \S+ )?--rm -i /;
const cacheBuild = /^docker run --rm --init --name herdr-ci-.+-cache /;
const runnerRuns = (calls: string) => calls.split("\n").filter((c) => runnerRun.test(c));
const commitSha = "1".repeat(40), lockBlob = "2".repeat(40), otherCommit = "3".repeat(40), otherLock = "4".repeat(40);
const LOADED_BOUND_MS = 30_000, HUNG_RUN_MS = 3 * LOADED_BOUND_MS, STOP_AT_ONCE_MS = 4_000;

function runJobStarted(eventName: string, payload: unknown) {
  return withTempDirSync("herdr-runner-hook-test-", (dir) => {
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify(payload));
    const parent = join(dir, "not-the-worker");
    if (process.platform === "darwin") symlinkSync(bashBin, parent);
    else { copyFileSync(bashBin, parent); chmodSync(parent, 0o755); }
    const result = spawnSync(parent, ["-c", 'bash "$0"; echo "next step ran"', jobStarted], {
      encoding: "utf8", timeout: 5_000,
      env: { PATH: process.env.PATH ?? "", GITHUB_EVENT_NAME: eventName, GITHUB_REPOSITORY: "devswha/ovis", GITHUB_EVENT_PATH: eventPath },
    });
    expect(result.error).toBeUndefined();
    return result;
  });
}

const HARNESS_LAUNCH = {
  namespace: () => ["bash", "-c", 'exec "$@" 2> >(exec cat >&2)', "bash", "unshare", "--user", "--map-root-user", "--pid", "--fork", "--mount-proc", "--kill-child", "bash", hookHarness, randomBytes(16).toString("hex")],
  container: () => ["python3", "-c", "import ctypes, os, sys\nif ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0: sys.exit(97)\nos.execv('/bin/bash', ['bash', *sys.argv[1:]])", hookHarness, "container"],
} as const;
type Isolation = keyof typeof HARNESS_LAUNCH;
type HookParent = "worker" | "nested" | "renamed" | "posing" | "gone" | "leaves" | `named:${string}`;
type HookPs = "procps" | "fails" | "silent" | "lookalike";

function probeIsolation(): { ok: true; mode: Isolation } | { ok: false; reason: string } {
  if (process.platform !== "linux") return { ok: false, reason: `no PID namespace or runner container on ${process.platform}` };
  const reasons: string[] = [];
  for (const mode of ["namespace", "container"] as const) {
    const found = withTempDirSync("herdr-runner-hook-probe-", (dir) => {
      const [cmd, ...args] = HARNESS_LAUNCH[mode]();
      const probe = spawnSync(cmd!, [...args, "probe"], { encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "", HARNESS_DIR: dir } });
      if (probe.status === 0 && probe.stdout.trim() === "isolated") return true;
      reasons.push(`${mode}: ${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}`);
      return false;
    });
    if (found) return { ok: true, mode };
  }
  return { ok: false, reason: reasons.join("; ") };
}

async function runHookIsolated(
  mode: Isolation, eventName: string, payload: unknown,
  event: { raw?: string; path?: "missing" | "directory" | "unset"; repository?: "unset"; closedOutput?: boolean; noJq?: boolean; parent?: HookParent; ps?: HookPs } = {},
) {
  return withTempDir("herdr-runner-hook-test-", async (dir) => {
    const eventFile = join(dir, "event.json");
    writeFileSync(eventFile, event.raw ?? JSON.stringify(payload));
    const eventPath = event.path === "missing" ? join(dir, "no-such-event.json") : event.path === "directory" ? dir : event.path === "unset" ? undefined : event.parent === "gone" ? join(dir, "event.fifo") : eventFile;
    const bin = join(dir, "bin");
    writeStub(bin, "logger", `printf '%s\\n' "$*" >>'${dir}/logger.log'\n`);
    if (event.noJq) symlinkSync(bashBin, join(bin, "bash"));
    let hook = jobStarted;
    if (event.ps) {
      const ans = { procps: 'exec /bin/ps "$@"\n', fails: "exit 1\n", silent: "exit 0\n", lookalike: 'case "$*" in *comm=*) echo /x/bin/Runner.Worker2;; *) exec /bin/ps "$@";; esac\n' }[event.ps];
      writeStub(bin, "ps", `printf '%s\\n' "$*" >>'${dir}/ps.log'\n${ans}`);
      const text = readFileSync(jobStarted, "utf8"), seam = "\nproc=/proc ps=/bin/ps\n";
      expect(text.split(seam).length).toBe(2);
      hook = join(dir, "job-started.sh");
      writeFileSync(hook, text.replace(seam, `\nproc='${dir}/no-proc' ps='${bin}/ps'\n`));
    }
    const harness = Bun.spawn([...HARNESS_LAUNCH[mode](), event.parent ?? "worker", event.closedOutput ? "closed" : "open"], {
      env: {
        PATH: process.env.PATH ?? "", HARNESS_DIR: dir, HOOK: hook, HOOK_PATH: event.noJq ? bin : `${bin}${delimiter}${process.env.PATH ?? ""}`,
        GITHUB_EVENT_NAME: eventName, GITHUB_RUN_ID: "job-started-test",
        ...(event.repository === "unset" ? {} : { GITHUB_REPOSITORY: "devswha/ovis" }),
        ...(eventPath === undefined ? {} : { GITHUB_EVENT_PATH: eventPath }),
      },
      stdout: "pipe", stderr: "pipe", timeout: 60_000, killSignal: "SIGKILL",
    });
    const [stdout, stderr, status] = await Promise.all([new Response(harness.stdout).text(), new Response(harness.stderr).text(), harness.exited]);
    const report = /^report (.*)$/m.exec(stdout)?.[1];
    if (status !== 0 || report === undefined) throw new Error(`hook-test-harness.sh exited ${status}: ${stdout}${stderr}`);
    const fields = new Map(report.split(" ").map((f) => [f.slice(0, f.indexOf("=")), f.slice(f.indexOf("=") + 1)]));
    const read = (n: string) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : "");
    return { parent: fields.get("parent"), hook: fields.get("hook"), nextStepRan: fields.get("next") === "ran", decoys: fields.get("decoys"), above: fields.get("above"), output: read("output"), pidOne: stderr, logged: read("logger.log"), psCalls: read("ps.log") };
  });
}

type Peer = { name: string; labels: string; worker?: boolean; age?: number; repo?: string };
type EnvFileKind = "present" | "missing" | "bare" | "secret" | "nul" | "twice" | "shards" | "offer" | "offer-refused" | "offer-zero";
const ENV_FILES: Partial<Record<EnvFileKind, string>> = {
  present: "# P620\n\nCHECK_HOST_MAX_RUNS=6\nCHECK_HOST_BROWSER_WORKERS=10\n",
  bare: "CHECK_HOST_MAX_RUNS=6\nGH_TOKEN\n",
  secret: "# P620\nCHECK_HOST_MAX_RUNS=6\nGH_TOKEN=ghp_synthetic_secret\n",
  nul: "CHECK_HOST_MAX_RUNS=6\nCHECK_HOST_TEST_SHARDS=6\u0000\n",
  twice: "CHECK_HOST_MAX_RUNS=3\nCHECK_HOST_TEST_SHARDS=6\nCHECK_HOST_MAX_RUNS=5\n",
  shards: "CHECK_HOST_TEST_SHARDS=6\n",
  offer: "CHECK_HOST_OFFER_CPU_PSI=10\nCHECK_HOST_OFFER_MEMORY_PSI=5\n",
  "offer-zero": "CHECK_HOST_OFFER_CPU_PSI=00\nCHECK_HOST_OFFER_MEMORY_PSI=5\n",
  "offer-refused": "CHECK_HOST_OFFER_CPU_PSI=10\nCHECK_HOST_OFFER_MEMORY_PSI=5.5\nCHECK_HOST_OFFER_DISK=1\n",
};

interface RunnerOptions {
  count?: number; ghTokenExitCode?: number; dockerExitCode?: number; failedSlot?: number; envFile?: EnvFileKind;
  offer?: boolean; offerPause?: string; offerPoll?: string; offerDir?: string; psi?: { cpu?: string; memory?: string } | "absent";
  peers?: Peer[]; grepReadError?: boolean; args?: string[]; cacheHome?: string; stateHome?: string;
  gitFetchExitCode?: number; cacheBuildExitCode?: number; hang?: "fetch" | "ls-remote" | "build"; stubborn?: boolean | "helper";
  repo?: string; defaultBranch?: string; branches?: string[]; slots?: "no-volume" | "fail" | "fail-later" | "started-elsewhere";
  networks?: "fail"; network?: string; takenSubnets?: string[]; routes?: string[]; addrs?: string[];
  routeGet?: "none" | "table" | "until-retry" | "lost-after-rm"; networkBlock?: string; selinux?: "on" | "chcon-fails";
}

const fakeNetworks = `held_networks() {
  for file in "$RUNNER_TEST_LOG".network-*; do
    case "$file" in *.network-rm-*) continue ;; esac
    [ -e "$file" ] && printf '%s %s\\n' "\${file##*.network-}" "$(cat "$file")"
  done
  if [ -n "\${RUNNER_TEST_NETWORK:-}" ] && ! ls "$RUNNER_TEST_LOG".network-rm-*-1-net >/dev/null 2>&1; then
    set -- $RUNNER_TEST_NETWORK; [ -n "\${2:-}" ] && printf 'from-before %s\\n' "$2"
  fi
  return 0
}
cidr() {
  bits="\${1#*/}" old="$IFS"; IFS=.; set -- \${1%/*}; IFS="$old"
  n=$(( ($1 << 24) + ($2 << 16) + ($3 << 8) + $4 )) size=$(( 1 << (32 - bits) ))
  echo "$(( n - n % size )) $(( n - n % size + size - 1 ))"
}
dotted() { echo "$(( $1 >> 24 & 255 )).$(( $1 >> 16 & 255 )).$(( $1 >> 8 & 255 )).$(( $1 & 255 ))"; }`;

function writePeers(path: string, peers: Peer[]) {
  writeFileSync(path, peers.map((p) => `${p.name}\t${p.labels}\t${p.worker ? 1 : 0}\t${p.age ?? ""}\t${p.repo ?? "owner/repo"}\n`).join(""));
}

function prepareRunner(options: RunnerOptions) {
  const tempDir = mkdtempSync(join(tmpdir(), "herdr-self-hosted-runner-test-"));
  const binDir = join(tempDir, "bin"), logPath = join(tempDir, "commands.log");
  writeStub(binDir, "gh", `printf 'gh %s\\n' "$*" >> "$RUNNER_TEST_LOG"
case " $* " in *registration-token*)
  if [ -n "\${RUNNER_TEST_TOKEN_GATE:-}" ]; then
    gate="$RUNNER_TEST_TOKEN_GATE"
    [ -z "\${RUNNER_TEST_TOKEN_GATES:-}" ] || gate="$gate.$(grep -c 'registration-token' "$RUNNER_TEST_LOG")"
    read -r go < "$gate"
  fi
  [ "\${GH_TOKEN_EXIT_CODE:-0}" -ne 0 ] && exit "$GH_TOKEN_EXIT_CODE"
  printf '%s\\n' mock-token ;;
esac\n`);
  writeStub(binDir, "docker", `${fakeNetworks}
printf 'docker %s\\n' "$(printf '%s' "$*" | tr '\\n' ' ')" >> "$RUNNER_TEST_LOG"
for last; do :; done
case "$1" in
  image) exit 0 ;;
  volume) [ "\${RUNNER_TEST_SLOTS:-}" = no-volume ] && exit 1; exit 0 ;;
  exec)
    [ -e "$RUNNER_TEST_LOG.keeper" ] || exit 1; echo made >> "$RUNNER_TEST_LOG.slots"
    case "\${RUNNER_TEST_SLOTS:-}" in fail) exit 1 ;; fail-later) [ "$(wc -l < "$RUNNER_TEST_LOG.slots")" -gt 1 ] && exit 1 ;; esac; exit 0 ;;
  network)
    case "$2" in
      inspect)
        if [ -e "$RUNNER_TEST_LOG.network-$last" ]; then printf '0 %s\\n' "$(cat "$RUNNER_TEST_LOG.network-$last")"
        elif [ -n "\${RUNNER_TEST_NETWORK:-}" ] && [ "\${last%-1-net}" != "$last" ] && [ ! -e "$RUNNER_TEST_LOG.network-rm-$last" ]; then printf '%s\\n' "$RUNNER_TEST_NETWORK"
        else exit 1; fi ;;
      rm)
        if [ ! -e "$RUNNER_TEST_LOG.network-$last" ] && [ -n "\${RUNNER_TEST_NETWORK:-}" ] && [ "\${last%-1-net}" != "$last" ] && [ ! -e "$RUNNER_TEST_LOG.network-rm-$last" ] && [ "\${RUNNER_TEST_NETWORK%% *}" != 0 ]; then
          echo "Error response from daemon: error while removing network: network $last has active endpoints" >&2; exit 1
        fi
        : > "$RUNNER_TEST_LOG.network-rm-$last"; rm -f "$RUNNER_TEST_LOG.network-$last" ;;
      create)
        [ "\${RUNNER_TEST_NETWORKS:-}" = fail ] && exit 1
        subnet="" prev=""; for arg; do [ "$prev" = --subnet ] && subnet="$arg"; prev="$arg"; done
        set -- $(cidr "$subnet"); low=$1 high=$2
        if held_networks | { while read -r _ other; do set -- $(cidr "$other"); [ "$1" -le "$high" ] && [ "$low" -le "$2" ] && exit 0; done; exit 1; }; then
          echo "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space" >&2; exit 1
        fi
        case " \${RUNNER_TEST_TAKEN:-} " in *" $subnet "*) echo "Error response from daemon: invalid pool request: Pool overlaps with other one on this address space" >&2; exit 1 ;; esac
        printf '%s\\n' "$subnet" > "$RUNNER_TEST_LOG.network-$last" ;;
    esac; exit 0 ;;
  container)
    [ "$2" = inspect ] || exit 1
    case "$last" in *-check-slots)
      [ -e "$RUNNER_TEST_LOG.keeper" ] && { echo true; exit 0; }
      [ -e "$RUNNER_TEST_LOG.keeper-looks" ] || exit 1; echo look >> "$RUNNER_TEST_LOG.keeper-looks"
      [ "$(wc -l < "$RUNNER_TEST_LOG.keeper-looks")" -ge 3 ] || { echo false; exit 0; }
      : > "$RUNNER_TEST_LOG.keeper"; echo true; exit 0 ;;
    esac
    case "$*" in *Config.Env*)
      if [ -n "\${RUNNER_TEST_PEERS:-}" ] && [ -f "$RUNNER_TEST_PEERS" ]; then
        peer="$(awk -F'\t' -v n="$last" '$1 == n { print $2 }' "$RUNNER_TEST_PEERS")"
        repo="$(awk -F'\t' -v n="$last" '$1 == n { print $5 }' "$RUNNER_TEST_PEERS")"
        [ -n "$peer" ] && { printf 'RUNNER_URL=https://github.com/%s\nRUNNER_NAME=%s\nRUNNER_LABELS=%s\n' "\${repo:-owner/repo}" "$last" "$peer"; exit 0; }
      fi ;;
    esac
    if [ -n "\${RUNNER_TEST_PEERS:-}" ] && [ -f "$RUNNER_TEST_PEERS" ] && awk -F'\t' -v n="$last" '$1 == n { found = 1 } END { exit !found }' "$RUNNER_TEST_PEERS"; then echo true; exit 0; fi
    [ -n "\${RUNNER_TEST_SLOT_HELD:-}" ] && [ -e "$RUNNER_TEST_SLOT_HELD" ] && { cat "$RUNNER_TEST_SLOT_HELD"; exit 0; }; exit 1 ;;
  ps) [ -n "\${RUNNER_TEST_PEERS:-}" ] && [ -f "$RUNNER_TEST_PEERS" ] && awk -F'\t' 'NF > 0 { print $1 }' "$RUNNER_TEST_PEERS" ;;
  top)
    case " $* " in *" -eo "*pid*) ;; *" -eo "*) echo "Error response from daemon: Couldn't find PID field in ps output" >&2; exit 1 ;; esac
    printf 'PID                 ELAPSED             COMMAND\n4170136             600                 tini -- /entrypoint.sh\n4173958             600                 /home/runner/actions-runner/bin/Runner.Listener run\n'
    [ -n "\${RUNNER_TEST_PEERS:-}" ] && [ -f "$RUNNER_TEST_PEERS" ] || exit 0
    if [ "$(awk -F'\t' -v n="$2" '$1 == n { print $3 }' "$RUNNER_TEST_PEERS")" = 1 ]; then
      age="$(awk -F'\t' -v n="$2" '$1 == n { print ($4 == "" ? 600 : $4) }' "$RUNNER_TEST_PEERS")"
      printf '4181708             %s                 /home/runner/actions-runner/bin/Runner.Worker spawnclient 151 154\n' "$age"
    fi ;;
  rm) case "$last" in *-1) [ -n "\${RUNNER_TEST_SLOT_HELD:-}" ] && rm -f "$RUNNER_TEST_SLOT_HELD" ;; esac; exit 0 ;;
  run)
    case " $* " in
      *" --cpuset-cpus 0-500 "*) echo "docker: Requested CPUs are not available" >&2; exit 125 ;;
      *" --cgroup-parent missing "*) echo "docker: cgroup-parent for systemd cgroup should be a valid slice" >&2; exit 125 ;;
      *" --entrypoint true "*) exit 0 ;;
      *" -d "*) [ "\${RUNNER_TEST_SLOTS:-}" = started-elsewhere ] && { : > "$RUNNER_TEST_LOG.keeper-looks"; exit 125; }; : > "$RUNNER_TEST_LOG.keeper"; exit 0 ;;
    esac
    shift; name=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = --name ]; then name="$2"; shift 2
      elif [ "$1" = -v ] && [ "\${2%:/cache/bun}" != "$2" ]; then touch "\${2%:/cache/bun}/package@1.0.0"; shift 2
      else shift; fi
    done
    case "$name" in *-cache)
      if [ -n "\${RUNNER_TEST_HANG_BUILD:-}" ]; then
        [ -n "\${RUNNER_TEST_STUBBORN:-}" ] && trap '' TERM
        printf x > "$RUNNER_TEST_HUNG"; exec "$(dirname "$0")/hang-sleep" 120
      fi
      exit "\${DOCKER_CACHE_EXIT:-0}" ;;
    esac
    IFS= read -r token || exit 1
    [ "\${name##*-}" = "\${DOCKER_FAIL_SLOT:-}" ] && exit "\${DOCKER_EXIT_CODE:-42}"
    exit 0 ;;
  *) exit 0 ;;
esac\n`);
  writeStub(binDir, "git", `printf 'git %s\\n' "$*" >> "$RUNNER_TEST_LOG"
dir=""; while :; do case "$1" in -C) dir="$2"; shift 2 ;; -c) shift 2 ;; *) break ;; esac; done
for last; do :; done
case "$1" in
  init) mkdir -p "$last/objects/pack" ;;
  config) shift; [ "$1" = --add ] && shift; if [ "$#" -ge 2 ]; then printf '%s\\n' "$2" >> "$dir/config.$1"; else head -n 1 "$dir/config.$1" 2>/dev/null; fi ;;
  fetch)
    if [ -n "\${RUNNER_TEST_HANG_FETCH:-}" ]; then
      if [ "\${RUNNER_TEST_STUBBORN:-}" = helper ]; then (trap '' TERM; exec "$(dirname "$0")/hang-sleep" 120) &
      elif [ -n "\${RUNNER_TEST_STUBBORN:-}" ]; then trap '' TERM; fi
      printf x > "$RUNNER_TEST_HUNG"; exec "$(dirname "$0")/hang-sleep" 120
    fi; exit "\${GIT_FETCH_EXIT:-0}" ;;
  ls-remote)
    if [ -n "\${RUNNER_TEST_HANG_LSREMOTE:-}" ]; then [ -n "\${RUNNER_TEST_STUBBORN:-}" ] && trap '' TERM; printf x > "$RUNNER_TEST_HUNG"; exec "$(dirname "$0")/hang-sleep" 120; fi
    case "$RUNNER_TEST_DEFAULT_BRANCH" in fail) exit 128 ;; '') ;; *) printf 'ref: refs/heads/%s\\tHEAD\\n' "$RUNNER_TEST_DEFAULT_BRANCH" ;; esac ;;
  symbolic-ref) if [ "$2" = -q ]; then cat "$dir/head" 2>/dev/null || echo refs/heads/main; else printf '%s\\n' "$last" > "$dir/head"; fi ;;
  rev-parse)
    rev="$last"; case "$rev" in HEAD*) rev="$(cat "$dir/head" 2>/dev/null || echo refs/heads/main)\${rev#HEAD}" ;; esac
    for branch in $RUNNER_TEST_BRANCHES; do
      if [ "$branch" = main ]; then commit=${commitSha} lock=${lockBlob}; else commit=${otherCommit} lock=${otherLock}; fi
      case "$rev" in "refs/heads/$branch"|"refs/heads/$branch^{commit}") echo "$commit"; exit 0 ;; "refs/heads/$branch:bun.lock") echo "$lock"; exit 0 ;; esac
    done; exit 1 ;;
esac; exit 0\n`);
  writeStub(binDir, "ip", `${fakeNetworks}
unrouted() { echo "RTNETLINK answers: Network is unreachable" >&2; exit 2; }
bridges() {
  held_networks | while read -r name subnet; do
    set -- "$1" $(cidr "$subnet"); dev="br-$(printf '%s' "$name" | cksum | cut -d' ' -f1)" gw="$(dotted $(( $2 + 1 )))" bc="$(dotted "$3")"
    if [ "$1" = route ]; then
      echo "$subnet dev $dev proto kernel scope link src $gw linkdown"
      echo "local $gw dev $dev table local proto kernel scope host src $gw"
      echo "broadcast $bc dev $dev table local proto kernel scope link src $gw linkdown"
    else echo "40: $dev    inet $gw/\${subnet#*/} brd $bc scope global $dev"; fi
  done
}
case "$*" in
  *"route get"*)
    case "\${RUNNER_TEST_ROUTE_GET:-}" in
      none) unrouted ;; table) printf '%s\\n' "1.1.1.1 via 192.168.0.1 dev eth1 table 100 src 192.168.0.10 uid 1000" "    cache"; exit 0 ;;
      until-retry) grep -qx 'sleep 30' "$RUNNER_TEST_LOG" || unrouted ;;
      lost-after-rm) grep -q '^docker network rm ' "$RUNNER_TEST_LOG" && unrouted ;;
    esac
    printf '%s\\n' "1.1.1.1 via 192.168.0.1 dev eth0 src 192.168.0.10 uid 1000" "    cache" ;;
  *route*)
    if [ "\${RUNNER_TEST_ROUTE_GET:-}" = table ]; then echo "default via 192.168.0.1 dev eth1 table 100 proto static"; else echo "default via 192.168.0.1 dev eth0 proto dhcp"; fi
    echo "192.168.0.0/24 dev eth0 proto kernel scope link src 192.168.0.10"
    [ -n "\${RUNNER_TEST_ROUTES:-}" ] && printf '%s\\n' "$RUNNER_TEST_ROUTES"; bridges route ;;
  *addr*) printf '%s\\n' "2: eth0    inet 192.168.0.10/24 brd 192.168.0.255 scope global eth0"
    [ -n "\${RUNNER_TEST_ADDRS:-}" ] && printf '%s\\n' "$RUNNER_TEST_ADDRS"; bridges addr ;;
esac; exit 0\n`);
  writeStub(binDir, "sleep", `if [ "$*" = 2 ]; then printf 'sleep 2\\n' >> "$RUNNER_TEST_LOG"; exit 0; fi
if [ -n "\${RUNNER_TEST_NO_BACKOFF:-}" ] && [ "$*" = 30 ]; then printf 'sleep 30\\n' >> "$RUNNER_TEST_LOG"; exit 0; fi
exec "${sleepBin}" "$@"\n`);
  writeStub(binDir, "selinuxenabled", '[ -n "${RUNNER_TEST_SELINUX:-}" ]\n');
  writeStub(binDir, "chcon", `printf 'chcon %s\\n' "$*" >> "$RUNNER_TEST_LOG"
[ "\${RUNNER_TEST_SELINUX:-}" != chcon-fails ] || exit 1
depth=0; [ "$1" = -R ] && depth=99
for arg; do case "$arg" in /*) [ -z "$(find "$arg" -maxdepth "$depth" -name foreign -print -quit)" ] || exit 1 ;; esac; done\n`);
  copyFileSync(sleepBin, join(binDir, "hang-sleep")); chmodSync(join(binDir, "hang-sleep"), 0o755);
  if (options.hang) spawnSync("mkfifo", [join(tempDir, "hung"), join(tempDir, "token-gate")]);
  const envFile = join(tempDir, "host.env");
  if (options.envFile && ENV_FILES[options.envFile] !== undefined) writeFileSync(envFile, ENV_FILES[options.envFile]!);
  if (options.grepReadError) writeStub(binDir, "grep", "echo 'grep: read error' >&2\nexit 2\n");

  const args = [script, "--repo", options.repo ?? "owner/repo", "--once", "--count", String(options.count ?? 1), ...(options.args ?? []), ...(options.offer ? ["--offer-when-room"] : []), ...(options.envFile ? ["--env-file", envFile] : [])];
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>), PATH: [binDir, process.env.PATH].filter(Boolean).join(delimiter),
    RUNNER_TEST_LOG: logPath, RUNNER_TEST_HUNG: join(tempDir, "hung"),
    ...(options.hang ? { RUNNER_TEST_TOKEN_GATE: join(tempDir, "token-gate") } : {}),
    ...(options.hang === "fetch" ? { RUNNER_TEST_HANG_FETCH: "1" } : options.hang === "build" ? { RUNNER_TEST_HANG_BUILD: "1" } : options.hang === "ls-remote" ? { RUNNER_TEST_HANG_LSREMOTE: "1" } : {}),
    ...(options.stubborn ? { RUNNER_TEST_STUBBORN: options.stubborn === "helper" ? "helper" : "1" } : {}),
    ...(options.slots ? { RUNNER_TEST_SLOTS: options.slots } : {}), ...(options.networks ? { RUNNER_TEST_NETWORKS: options.networks } : {}),
    ...(options.network ? { RUNNER_TEST_NETWORK: options.network } : {}), ...(options.takenSubnets ? { RUNNER_TEST_TAKEN: options.takenSubnets.join(" ") } : {}),
    ...(options.routes ? { RUNNER_TEST_ROUTES: options.routes.join("\n") } : {}), ...(options.addrs ? { RUNNER_TEST_ADDRS: options.addrs.join("\n") } : {}),
    ...(options.routeGet ? { RUNNER_TEST_ROUTE_GET: options.routeGet } : {}), ...(options.networkBlock !== undefined ? { OVIS_CI_NETWORK_BLOCK: options.networkBlock } : {}),
    RUNNER_TEST_SELINUX: options.selinux ?? "", RUNNER_TEST_DEFAULT_BRANCH: options.defaultBranch ?? "main", RUNNER_TEST_BRANCHES: (options.branches ?? ["main"]).join(" "),
    XDG_CACHE_HOME: options.cacheHome ?? join(tempDir, "cache"), XDG_STATE_HOME: options.stateHome ?? join(tempDir, "state"),
    GIT_FETCH_EXIT: String(options.gitFetchExitCode ?? 0), DOCKER_CACHE_EXIT: String(options.cacheBuildExitCode ?? 0),
    GH_TOKEN_EXIT_CODE: String(options.ghTokenExitCode ?? 0), DOCKER_EXIT_CODE: String(options.dockerExitCode ?? 42), DOCKER_FAIL_SLOT: String(options.failedSlot ?? ""),
    ...(options.offer || options.offerPause !== undefined || options.offerPoll !== undefined || options.offerDir !== undefined || options.psi !== undefined
      ? { OVIS_RUNNER_OFFER_DIR: options.offerDir ?? join(tempDir, "offer"), OVIS_RUNNER_OFFER_POLL: options.offerPoll ?? "1", OVIS_RUNNER_OFFER_PAUSE: options.offerPause ?? "0" } : {}),
    ...(options.psi === undefined ? {} : { OVIS_RUNNER_PSI_DIR: join(tempDir, "psi") }),
    ...(options.peers === undefined ? {} : { RUNNER_TEST_PEERS: join(tempDir, "peers") }),
  };
  if (options.psi !== undefined && options.psi !== "absent") {
    mkdirSync(join(tempDir, "psi"), { recursive: true });
    const psiText = (v: string) => `some avg10=${v} avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`;
    for (const r of ["cpu", "memory"] as const) if (options.psi[r] !== undefined) writeFileSync(join(tempDir, "psi", r), psiText(options.psi[r]!));
  }
  if (options.peers !== undefined) writePeers(join(tempDir, "peers"), options.peers);
  if (options.networkBlock === undefined) delete env.OVIS_CI_NETWORK_BLOCK;
  return { tempDir, args, env, logPath, envFile, peers: join(tempDir, "peers") };
}

function runRunner(options: RunnerOptions = {}) {
  const { tempDir, args, env, logPath, envFile } = prepareRunner(options);
  try {
    const result = spawnSync("bash", args, { encoding: "utf8", timeout: 10_000, env });
    expect(result.error).toBeUndefined();
    return { result, calls: existsSync(logPath) ? readFileSync(logPath, "utf8") : "", envFile };
  } finally { rmSync(tempDir, { recursive: true, force: true }); }
}

function launchRunner(options: RunnerOptions) {
  const prepared = prepareRunner(options);
  const { tempDir, args, env, logPath } = prepared;
  const stdout = openSync(join(tempDir, "stdout"), "w"), stderr = openSync(join(tempDir, "stderr"), "w");
  const child = spawn("bash", args, { env, stdio: ["ignore", stdout, stderr], detached: true });
  const exited = new Promise<number | null>((r) => child.once("exit", r));
  const calls = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
  const stderrText = () => (existsSync(join(tempDir, "stderr")) ? readFileSync(join(tempDir, "stderr"), "utf8") : "");
  const until = async (pattern: RegExp, what: string, source: () => string = calls) => {
    const deadline = Date.now() + LOADED_BOUND_MS;
    while (!pattern.test(source()) && Date.now() < deadline) await Bun.sleep(25);
    if (!pattern.test(source())) throw new Error(`the launcher never ${what}:\ncalls: ${calls()}\nstderr: ${stderrText()}`);
    return source();
  };
  return {
    ...prepared, child, calls, stderr: stderrText, until,
    ended: () => Promise.race([exited, Bun.sleep(LOADED_BOUND_MS).then(() => "still running" as const)]),
    async stop() {
      try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      await exited; closeSync(stdout); closeSync(stderr); rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

async function endsWithin(argv: string[], ms: number) {
  const proc = Bun.spawn(argv, { stdout: "ignore", stderr: "ignore" });
  const status = await Promise.race([proc.exited, Bun.sleep(ms).then(() => null)]);
  if (status === null) proc.kill("SIGKILL");
  await proc.exited;
  return status === 0;
}

async function runRunnerUntilHung(options: RunnerOptions & { hang: "fetch" | "ls-remote" | "build" }, signal: NodeJS.Signals | null, endMs = LOADED_BOUND_MS) {
  const { tempDir, args, env, logPath } = prepareRunner(options);
  const child = Bun.spawn(["bash", ...args], { env, stdout: "ignore", stderr: "pipe" });
  const stderrText = new Response(child.stderr).text();
  let release: ReturnType<typeof Bun.spawn> | undefined;
  try {
    if (!await endsWithin(["head", "-c", "1", env.RUNNER_TEST_HUNG!], LOADED_BOUND_MS)) throw new Error("the stub never hung");
    if (!signal) release = Bun.spawn(["sh", "-c", 'echo go > "$0"', env.RUNNER_TEST_TOKEN_GATE!], { stdout: "ignore", stderr: "ignore" });
    if (signal) child.kill(signal);
    const ended = await Promise.race([child.exited, Bun.sleep(endMs).then(() => "still running" as const)]);
    const stuck = spawnSync("pgrep", ["-f", tempDir], { encoding: "utf8" }).stdout.trim();
    return { ended, stderr: await Promise.race([stderrText, Bun.sleep(LOADED_BOUND_MS).then(() => "")]), calls: existsSync(logPath) ? readFileSync(logPath, "utf8") : "", stuck, cacheHome: env.XDG_CACHE_HOME! };
  } finally {
    release?.kill("SIGKILL"); child.kill("SIGKILL"); spawnSync("pkill", ["-KILL", "-f", tempDir]); await child.exited;
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("self-hosted runner launcher", () => {
  const subnetsAsked = (calls: string, slot?: number) => calls.split("\n").flatMap((c) => (slot === undefined || c.endsWith(`-${slot}-net`) ? /^docker network create .*--subnet (\S+) /.exec(c)?.[1] ?? [] : []));
  const networkChanges = (calls: string) => {
    const lines = calls.split("\n"), runner = lines.findIndex((c) => runnerRun.test(c));
    expect(runner).toBeGreaterThanOrEqual(0);
    return lines.slice(0, runner).filter((c) => /^docker network (rm|create) /.test(c)).map((c) => c.replace(/ herdr-ci-\S+-net$/, ""));
  };
  const changesBeforeStop = (calls: string) => {
    const lines = calls.split("\n"), lastStop = Math.max(...lines.map((c, i) => (/^docker stop -t 30 herdr-ci-\S+-\d+$/.test(c) ? i : -1)));
    return lines.slice(0, lastStop).filter((c) => /^docker network (rm|create) /.test(c));
  };

  async function runUntilToken(options: RunnerOptions, tokens = 1) {
    const { tempDir, args, env, logPath } = prepareRunner({ ...options, args: ["--no-cache", ...(options.args ?? [])] });
    const gate = join(tempDir, "token-gate");
    spawnSync("mkfifo", Array.from({ length: tokens + 1 }, (_, i) => `${gate}.${i + 1}`));
    const child = spawn("bash", args.filter((a) => a !== "--once"), { env: { ...env, RUNNER_TEST_TOKEN_GATE: gate, RUNNER_TEST_TOKEN_GATES: "1", RUNNER_TEST_NO_BACKOFF: "1" }, detached: true, stdio: "ignore" });
    const exited = new Promise((r) => child.once("exit", r));
    try {
      const reached = await endsWithin(["sh", "-c", 'i=1; while [ "$i" -le "$1" ]; do echo go > "$0.$i"; i=$((i + 1)); done', gate, String(tokens)], LOADED_BOUND_MS);
      return { reached, calls: readFileSync(logPath, "utf8") };
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      await exited; rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it("handles --help, defaults, tmpfs, ulimits, env-file, cpuset, cgroup-parent, reserved labels, exit propagation, and waits", () => {
    const help = spawnSync("bash", [script, "--help"], { encoding: "utf8" });
    expect([help.status, help.stdout.includes("[--offer-when-room]"), help.stdout.includes("set -euo pipefail")]).toEqual([0, true, false]);

    const def = runRunner(), defRun = runnerRuns(def.calls)[0]!;
    expect([def.result.status, defRun.includes("--cpus"), defRun.includes("--memory"), defRun.includes("--shm-size 2g"), defRun.includes("--tmpfs"), defRun.includes("--ulimit core=0:1 ")]).toEqual([0, false, false, true, false, true]);
    expect([def.calls.includes("--env-file"), def.calls.includes("--cpuset-cpus"), def.calls.includes("--cgroup-parent")]).toEqual([false, false, false]);

    // sleep 2 before every container
    const dLines = def.calls.split("\n"), waits = dLines.map((c, i) => (c === "sleep 2" ? i : -1)).filter((i) => i >= 0);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(dLines.findLastIndex((c) => /^docker container inspect .*herdr-ci-\S+-1$/.test(c)));
    const firstOp = Math.min(dLines.findLastIndex((c) => c.startsWith("docker exec ")), dLines.findIndex((c) => c.startsWith("docker network ")), dLines.findIndex((c) => c.includes("registration-token")), dLines.findIndex((c) => runnerRun.test(c)));
    expect(firstOp).toBeGreaterThanOrEqual(0); expect(waits[0]).toBeLessThan(firstOp);
    const two = runRunner({ count: 2 });
    expect([two.result.status, two.calls.split("\n").filter((c) => c === "sleep 2").length, runnerRuns(two.calls).length]).toEqual([0, 2, 2]);
    for (const r of runnerRuns(two.calls)) expect(r).toContain("--ulimit core=0:1 ");

    // tmpfs
    const tmpfs = runRunner({ count: 2, args: ["--work-tmpfs", "16g"] });
    expect([tmpfs.result.status, runnerRuns(tmpfs.calls).length]).toEqual([0, 2]);
    for (const r of runnerRuns(tmpfs.calls)) {
      expect(r).toContain("--tmpfs /w:rw,exec,nosuid,size=16g,uid=1001,gid=1001,mode=0755");
      expect(r).toContain("--tmpfs /tmp:rw,exec,nosuid,size=16g,mode=1777");
    }
    for (const bad of ["16", "0g", "16t", "1,uid=0g", "123456g", "g"]) expect(runRunner({ args: ["--work-tmpfs", bad] }).result.status).toBe(2);

    // env-file passed to runners only, never keeper; cpuset + cgroup-parent
    const ef = runRunner({ count: 2, envFile: "present" });
    expect([ef.result.status, runnerRuns(ef.calls).length]).toEqual([0, 2]);
    for (const c of runnerRuns(ef.calls)) expect(c).toContain(`--env-file ${ef.envFile} herdr-ci-runner:local`);
    expect(ef.calls.split("\n").filter((c) => c.startsWith("docker run -d ")).every((c) => !c.includes("--env-file"))).toBe(true);

    const cpu = runRunner({ count: 2, args: ["--cpuset-cpus", "0-95"] }), cpuRuns = cpu.calls.split("\n").filter((c) => c.startsWith("docker run "));
    expect([cpu.result.status, cpuRuns.filter((c) => c.startsWith("docker run --cpuset-cpus 0-95 -d ")).length, runnerRuns(cpu.calls).length]).toEqual([0, 1, 2]);
    for (const c of cpuRuns) expect(c).toContain("--cpuset-cpus 0-95 ");

    const cg = runRunner({ count: 2, args: ["--cgroup-parent", "ovis-ci.slice", "--cpuset-cpus", "0-95"] });
    expect([cg.result.status, runnerRuns(cg.calls).length]).toEqual([0, 2]);
    for (const c of cg.calls.split("\n").filter((l) => l.startsWith("docker run "))) expect(c).toContain("--cpuset-cpus 0-95 --cgroup-parent ovis-ci.slice ");
    const built = runRunner({ args: ["--build", "--cgroup-parent", "ovis-ci.slice"] }).calls.split("\n").filter((c) => c.startsWith("docker build "));
    expect([built.length, built[0]!.startsWith("docker build --cgroup-parent ovis-ci.slice -t "), runRunner({ args: ["--build"] }).calls.includes("--cgroup-parent")]).toEqual([1, true, false]);

    // reserved slots & labels
    const labelsBySlot = (args: string[], count = 3) => {
      const r = runRunner({ count, args }); expect(r.result.status).toBe(0);
      return Object.fromEntries(runnerRuns(r.calls).map((c) => [c.match(/--name herdr-ci-.+-(\d+) /)![1], c.match(/-e RUNNER_LABELS=(\S+) /)![1]]));
    };
    expect(labelsBySlot([])).toEqual({ 1: "self-hosted-ovis", 2: "self-hosted-ovis", 3: "self-hosted-ovis" });
    expect(labelsBySlot(["--reserved", "2"])).toEqual({ 1: "self-hosted-ovis-main", 2: "self-hosted-ovis-main", 3: "self-hosted-ovis" });
    expect(labelsBySlot(["--reserved", "1", "--reserved-labels", "main-only", "--labels", "pr-only"])).toEqual({ 1: "main-only", 2: "pr-only", 3: "pr-only" });
    expect(labelsBySlot(["--reserved", "2"], 2)).toEqual({ 1: "self-hosted-ovis-main", 2: "self-hosted-ovis-main" });

    // exit codes & token failure
    expect(runRunner({ dockerExitCode: 42, failedSlot: 1 }).result.status).toBe(42);
    for (const failedSlot of [1, 2]) expect(runRunner({ count: 2, dockerExitCode: 42, failedSlot }).result.status).toBe(42);
    const noTok = runRunner({ ghTokenExitCode: 1 });
    expect([noTok.result.status, runnerRuns(noTok.calls)]).toEqual([1, []]);
  }, 60_000);

  it("refuses invalid --env-file, --cgroup-parent, --cpuset-cpus, and --reserved before starting anything", () => {
    for (const [opts, needle, forbid] of [
      [{ envFile: "missing" }, "--env-file", null],
      [{ envFile: "bare" }, "refused line(s): 2\n", null],
      [{ envFile: "secret" }, "refused line(s): 3\n", "ghp_synthetic_secret"],
      [{ envFile: "nul" }, "refused line(s): 2\n", null],
      [{ envFile: "present", grepReadError: true }, "could not read", null],
      [{ count: 2, args: ["--cgroup-parent", "missing"] }, "--cgroup-parent missing", null],
      [{ count: 2, args: ["--cpuset-cpus", "0-500"] }, "--cpuset-cpus 0-500", null],
    ] as [RunnerOptions, string, string | null][]) {
      const { result, calls } = runRunner(opts);
      expect([result.status, result.stderr.includes(needle)]).toEqual([2, true]);
      if (forbid) { expect(result.stderr).not.toContain(forbid); expect(result.stderr).not.toContain("GH_TOKEN"); }
      expect(calls).not.toContain("registration-token");
      expect(calls.split("\n").filter((c) => runnerRun.test(c) || c.includes(" -d "))).toEqual([]);
    }
    for (const reserved of ["x", "-1", "1.5", "4", "18446744073709551616"]) {
      const { result, calls } = runRunner({ count: 3, args: ["--reserved", reserved] });
      expect([result.status, result.stderr.includes("--reserved"), calls]).toEqual([2, true, ""]);
    }
    withTempDirSync("herdr-runner-dash-", (cwd) => {
      writeFileSync(join(cwd, "-"), "GH_TOKEN\n");
      const bin = join(cwd, "bin");
      for (const t of ["gh", "docker"]) writeStub(bin, t, "exit 1\n");
      const r = spawnSync("bash", [script, "--repo", "owner/repo", "--once", "--env-file", "-"], { cwd, encoding: "utf8", timeout: 10_000, input: "", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` } });
      expect([r.error, r.status, r.stderr.includes("refused line(s): 1\n")]).toEqual([undefined, 2, true]);
    });
  }, 30_000);

  it("mounts build cache read-only with per-slot outbox, empties/falls back safely, and applies SELinux labels", () => {
    withTempDirSync("herdr-runner-build-cache-test-", (home) => {
      const stateHome = join(home, "state"), root = join(home, "shm/owner/repo"), outboxes = join(stateHome, "ovis-ci-runner/build-outbox/owner/repo");
      const { result, calls } = runRunner({ count: 2, stateHome, args: ["--build-cache", join(home, "shm"), "--build-cache-writer", "devswha"] });
      expect(result.status).toBe(0);
      const lines = calls.split("\n"), locks = `herdr-ci-${shortHost}-build-cache-locks`;
      expect(lines).toContain(`docker volume create --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=16m,mode=1777 ${locks}`);
      const runners = runnerRuns(calls); expect(runners).toHaveLength(2);
      for (const c of runners) {
        const name = /--name (\S+)/.exec(c)![1]!;
        expect(c).toContain(`-v ${root}/entries:/build-cache:ro -v ${locks}:/build-cache-locks -v ${outboxes}/${name}:/build-cache-outbox `);
        expect(c).toContain("-e OVIS_BUILD_CACHE_DIR=/build-cache -e OVIS_BUILD_CACHE_LOCKS=/build-cache-locks -e OVIS_BUILD_CACHE_OUTBOX=/build-cache-outbox -e OVIS_BUILD_CACHE_WRITER=devswha ");
        expect(c).not.toMatch(/entries:\/build-cache(?!:ro)/); expect(c).not.toContain(`-v ${root}/used`);
      }
      expect(lines.filter((c) => c.startsWith("docker run -d ")).every((c) => !c.includes("build-cache"))).toBe(true);
      const mode = (p: string) => spawnSync("stat", ["-c", "%a", p], { encoding: "utf8" }).stdout.trim();
      const first = join(outboxes, `herdr-ci-${shortHost}-1`);
      expect([mode(join(root, "entries")), mode(join(root, "used")), mode(first)]).toEqual(["755", "755", "1777"]);
      expect(runRunner().calls).not.toMatch(/:\/build-cache|OVIS_BUILD_CACHE_|build-cache-locks/);

      writeFiles(first, { "junk/blob": "x" }); mkdirSync(join(outboxes, ".taken/left"), { recursive: true });
      const again = runRunner({ stateHome, args: ["--build-cache", join(home, "shm")] });
      expect(again.calls.split("\n").filter((c) => c.includes(`-v ${first}:/outbox `) && c.includes("--user 1001:1001"))).toHaveLength(1);
      expect(again.calls.split("\n").filter((c) => c.includes(`--cap-add DAC_OVERRIDE --user 0:0 -v ${outboxes}/.taken:/taken `)).length).toBeGreaterThanOrEqual(1);

      writeFileSync(join(first, `${"a".repeat(64)}.claim`), "7 1\n"); chmodSync(first, 0o555);
      try {
        const kept = runRunner({ stateHome, args: ["--build-cache", join(home, "shm")] });
        expect(kept.result.stderr).toContain("its build cache outbox could not be emptied: starting it without the build cache");
        const started = kept.calls.split("\n").filter((c) => c.includes(`--name herdr-ci-${shortHost}-1 `));
        expect(started).toHaveLength(1); expect(started[0]).not.toMatch(/:\/build-cache|OVIS_BUILD_CACHE_|build-cache-locks/);
      } finally { chmodSync(first, 0o1777); }
      for (const mb of ["0", "00", "0000"]) expect(runRunner({ args: ["--build-cache", join(home, "shm"), "--build-cache-max-mb", mb] }).result.status).toBe(2);
      expect(runRunner({ args: ["--build-cache", join(home, "shm"), "--build-cache-writer", "a b"] }).result.status).toBe(2);
    });

    withTempDirSync("herdr-runner-build-cache-selinux-test-", (home) => {
      const stateHome = join(home, "state"), args = ["--build-cache", join(home, "cache")];
      const outboxes = join(stateHome, "ovis-ci-runner/build-outbox/owner/repo"), slot = join(outboxes, `herdr-ci-${shortHost}-1`);
      const off = runRunner({ stateHome, args });
      expect([off.calls.includes("chcon"), runnerRuns(off.calls)[0]!.includes(":/build-cache:ro ")]).toEqual([false, true]);
      writeFiles(slot, { "left/foreign": "x" });
      const on = runRunner({ stateHome, args, selinux: "on" });
      expect(on.result.status).toBe(0);
      const lines = on.calls.split("\n"), rIdx = lines.findIndex((l) => runnerRun.test(l));
      for (const call of [`chcon -R -t container_file_t -l s0 ${join(home, "cache/owner/repo")}`, `chcon -t container_file_t -l s0 ${outboxes}`, `chcon -t container_file_t -l s0 ${slot}`]) {
        expect(lines.indexOf(call)).toBeGreaterThanOrEqual(0); expect(lines.indexOf(call)).toBeLessThan(rIdx);
      }
      expect([on.result.stderr.includes("container_file_t for SELinux"), runnerRuns(on.calls)[0]!.includes(":/build-cache:ro ")]).toEqual([false, true]);
      const refused = runRunner({ stateHome, args, selinux: "chcon-fails" });
      expect([refused.result.status, refused.result.stderr.includes("container_file_t for SELinux: running without it"), /(:\/build-cache|OVIS_BUILD_CACHE_)/.test(runnerRuns(refused.calls)[0]!)]).toEqual([0, true, false]);
    });
  }, 60_000);

  it("waits for a held slot container and removes a stopped one", async () => {
    const p1 = prepareRunner({});
    const held = join(p1.tempDir, "slot-held"); writeFileSync(held, "true\n");
    const child = Bun.spawn(["bash", ...p1.args], { env: { ...p1.env, RUNNER_TEST_SLOT_HELD: held }, stdout: "ignore", stderr: "ignore" });
    try {
      const calls = () => (existsSync(p1.logPath) ? readFileSync(p1.logPath, "utf8") : "");
      const deadline = Date.now() + LOADED_BOUND_MS;
      while (!/docker container inspect .*herdr-ci-\S+-1/.test(calls()) && Date.now() < deadline) await Bun.sleep(25);
      expect([/docker container inspect .*herdr-ci-\S+-1/.test(calls()), calls().includes("registration-token"), runnerRuns(calls()), calls().includes("sleep 2")]).toEqual([true, false, [], false]);
      rmSync(held);
      expect(await Promise.race([child.exited, Bun.sleep(LOADED_BOUND_MS).then(() => "still running")])).toBe(0);
      const lines = calls().split("\n");
      expect(runnerRuns(calls())).toHaveLength(1);
      expect(lines.indexOf("sleep 2")).toBeGreaterThan(lines.findLastIndex((c) => /docker container inspect .*herdr-ci-\S+-1$/.test(c)));
      expect(lines.indexOf("sleep 2")).toBeLessThan(lines.findIndex((c) => runnerRun.test(c)));
    } finally { child.kill("SIGKILL"); await child.exited; rmSync(p1.tempDir, { recursive: true, force: true }); }

    const p2 = prepareRunner({});
    try {
      const stopped = join(p2.tempDir, "slot-held"); writeFileSync(stopped, "false\n");
      expect(spawnSync("bash", p2.args, { encoding: "utf8", timeout: LOADED_BOUND_MS, env: { ...p2.env, RUNNER_TEST_SLOT_HELD: stopped } }).status).toBe(0);
      const lines = readFileSync(p2.logPath, "utf8").split("\n");
      expect([lines.some((c) => /^docker rm -f herdr-ci-\S+-1$/.test(c)), runnerRuns(lines.join("\n")).length]).toEqual([true, 1]);
    } finally { rmSync(p2.tempDir, { recursive: true, force: true }); }
  }, HUNG_RUN_MS);

  it("allocates per-slot /28 docker networks avoiding host routes/addrs, overlaps, missing default routes, and invalid blocks", async () => {
    const two = runRunner({ count: 2 }), lines2 = two.calls.split("\n");
    expect(two.result.status).toBe(0);
    const runners2 = lines2.map((call, index) => ({ call, index })).filter(({ call }) => runnerRun.test(call));
    const nets = runners2.map(({ call, index }) => {
      const net = `${call.match(/--name (\S+)/)![1]!}-net`;
      expect(call.match(/--network \S+/g)).toEqual([`--network ${net}`]);
      const slot = Number(net.match(/-(\d+)-net$/)![1]);
      const made = lines2.indexOf(`docker network create --driver bridge --subnet 10.213.0.${16 * (slot - 1)}/28 ${net}`);
      expect(made).toBeGreaterThanOrEqual(0); expect(made).toBeLessThan(index);
      return net;
    });
    expect(new Set(nets).size).toBe(2);
    const lastStop = Math.max(...lines2.map((c, i) => (/^docker stop -t 30 herdr-ci-\S+-\d+$/.test(c) ? i : -1)));
    for (const n of nets) expect(lines2.indexOf(`docker network rm ${n}`)).toBeGreaterThan(lastStop);

    const routed = runRunner({ routes: ["0.0.0.0/1 via 10.8.0.1 dev tun0", "128.0.0.0/1 via 10.8.0.1 dev tun0", "10.213.0.0/28 dev br-a proto kernel scope link src 10.213.0.1 linkdown", "unreachable 10.213.0.32/27"], addrs: ["9: br-b    inet 10.213.0.20/30 brd 10.213.0.23 scope global br-b"] });
    expect([routed.result.status, subnetsAsked(routed.calls), runnerRuns(routed.calls).length]).toEqual([0, ["10.213.0.64/28"], 1]);
    for (const host of [{ addrs: ["7: tun0    inet 10.213.0.6 peer 10.213.0.5/32 scope global tun0"] }, { routes: ["local 10.213.0.6 dev tun0 table local proto kernel scope host src 10.213.0.6"] }]) {
      const r = runRunner(host); expect([r.result.status, subnetsAsked(r.calls)]).toEqual([0, ["10.213.0.16/28"]]);
    }
    const fourQuarters = ["0.0.0.0/2", "64.0.0.0/2", "128.0.0.0/2", "192.0.0.0/2"].map((r) => `${r} dev tun0 scope link`);
    for (const routes of [["10.0.0.0/7 via 10.8.0.1 dev tun0"], ["0.0.0.0/1 via 10.8.0.1 dev tun0"], fourQuarters]) expect(subnetsAsked(runRunner({ routes }).calls)).toEqual(["10.213.0.0/28"]);
    expect(subnetsAsked(runRunner({ routes: [...fourQuarters, "10.213.0.0/28 dev eth1 proto kernel scope link src 10.213.0.2"] }).calls)).toEqual(["10.213.0.16/28"]);

    for (const routes of [["10.0.0.0/8 via 10.8.0.1 dev tun0"], [...fourQuarters, "10.0.0.0/8 via 10.8.0.1 dev tun0"]]) {
      const full = runRunner({ routes });
      expect([full.result.status, subnetsAsked(full.calls), full.calls.includes("registration-token")]).toEqual([1, [], false]);
      expect(full.result.stderr).toMatch(/\[herdr-ci-\S+-1\] .*OVIS_CI_NETWORK_BLOCK.*; retrying in 30s/);
      expect(subnetsAsked(runRunner({ routes, networkBlock: "172.16.0.0/16" }).calls)).toEqual(["172.16.0.0/28"]);
    }

    const wrap = runRunner({ count: 2, networkBlock: "10.213.0.0/24", network: "0 10.213.0.32/28", routes: ["10.213.0.16/28 dev eth1", "10.213.0.48/28 dev eth1", "10.213.0.64/26 dev eth1", "10.213.0.128/25 dev eth1"] });
    expect([wrap.result.status, subnetsAsked(wrap.calls, 1), subnetsAsked(wrap.calls, 2)]).toEqual([0, [], ["10.213.0.0/28"]]);
    expect(subnetsAsked(runRunner({ takenSubnets: ["10.213.0.0/28", "10.213.0.16/28"] }).calls)).toEqual(["10.213.0.0/28", "10.213.0.16/28", "10.213.0.32/28"]);

    const taken16 = Array.from({ length: 16 }, (_, i) => `10.213.0.${16 * i}/28`);
    const retry16 = await runUntilToken({ takenSubnets: taken16 });
    const l16 = retry16.calls.split("\n"), r16 = l16.indexOf("sleep 30");
    expect([retry16.reached, r16 >= 0, subnetsAsked(l16.slice(0, r16).join("\n")), subnetsAsked(l16.slice(r16).join("\n"))]).toEqual([true, true, taken16, ["10.213.1.0/28"]]);

    // default route checks
    const none = runRunner({ routeGet: "none", network: "0 172.18.0.0/16" });
    expect([none.result.status, changesBeforeStop(none.calls), none.calls.includes("registration-token")]).toEqual([1, [], false]);
    expect(none.result.stderr).toMatch(/\[herdr-ci-\S+-1\] this host has no default route yet.*; retrying in 30s/);
    expect(subnetsAsked(runRunner({ routeGet: "table" }).calls)).toEqual(["10.213.0.0/28"]);
    const lost = runRunner({ routeGet: "lost-after-rm", network: "0 172.18.0.0/16" });
    expect([lost.result.status, changesBeforeStop(lost.calls).map((c) => c.replace(/ herdr-ci-\S+-net$/, ""))]).toEqual([1, ["docker network rm"]]);
    const later = await runUntilToken({ routeGet: "until-retry" }), lLat = later.calls.split("\n"), rLat = lLat.indexOf("sleep 30");
    expect([later.reached, rLat >= 0, subnetsAsked(lLat.slice(0, rLat).join("\n")), subnetsAsked(lLat.slice(rLat).join("\n"))]).toEqual([true, true, [], ["10.213.0.0/28"]]);

    // network reuse, remake, busy network refusal, bad blocks, create failure
    expect(networkChanges(runRunner({ network: "0 10.213.0.48/28" }).calls)).toEqual([]);
    const twice = await runUntilToken({}, 2);
    expect([twice.reached, twice.calls.split("\n").filter((c) => c.includes("registration-token")).length >= 2, subnetsAsked(twice.calls), twice.calls.includes("docker network rm")]).toEqual([true, true, ["10.213.0.0/28"], false]);
    for (const net of ["0 172.18.0.0/16", "0 10.213.0.0/24", "0 10.213.0.48/28 10.213.0.64/28", "0"]) {
      const r = runRunner({ network: net });
      expect([r.result.status, networkChanges(r.calls)]).toEqual([0, ["docker network rm", "docker network create --driver bridge --subnet 10.213.0.0/28"]]);
      expect(runnerRuns(r.calls)[0]).toMatch(/ --network herdr-ci-\S+-1-net /);
    }
    for (const net of ["1 192.168.0.0/20", "1 10.213.0.0/24", "1"]) {
      const p = prepareRunner({ network: net });
      try {
        const res = spawnSync("bash", p.args, { encoding: "utf8", timeout: 10_000, env: p.env });
        const c = readFileSync(p.logPath, "utf8");
        expect([res.error, res.status, c.includes("docker network create"), changesBeforeStop(c), c.includes("registration-token"), runnerRuns(c), readdirSync(p.tempDir).filter((f) => f.includes(".network-rm-"))])
          .toEqual([undefined, 1, false, [], false, [], []]);
        expect(res.stderr).toMatch(/\[herdr-ci-\S+-1\] .*herdr-ci-\S+-1-net \(\S.*; retrying in 30s/);
        expect(c).toMatch(/^docker network rm herdr-ci-\S+-1-net$/m);
      } finally { rmSync(p.tempDir, { recursive: true, force: true }); }
    }
    for (const b of ["192.168.100.0/24", "192.168.0.0/16", "8.8.0.0/16", "100.64.0.0/16", "172.17.0.0/16", "172.30.0.0/24", "172.16.0.0/12", "10.213.0.1/16", "10.213.0.0/28", "10.213.0.0", "010.213.0.0/16"]) {
      const r = runRunner({ networkBlock: b });
      expect([r.result.status, r.result.stderr.includes(`OVIS_CI_NETWORK_BLOCK=${b} `), r.calls]).toEqual([2, true, ""]);
    }
    for (const [b, s] of [["10.77.0.0/24", "10.77.0.0/28"], ["172.16.0.0/16", "172.16.0.0/28"], ["172.16.5.0/24", "172.16.5.0/28"]] as const) {
      expect(subnetsAsked(runRunner({ networkBlock: b }).calls)).toEqual([s]);
    }
    const failNet = runRunner({ networks: "fail" }), tried = subnetsAsked(failNet.calls);
    expect([failNet.result.status, tried.length > 1 && tried.length <= 16, new Set(tried).size === tried.length, failNet.calls.includes("registration-token"), runnerRuns(failNet.calls)]).toEqual([1, true, true, false, []]);
    expect(failNet.result.stderr).toMatch(/\[herdr-ci-\S+-1\] could not make the docker network herdr-ci-\S+-1-net; retrying in 30s/);
  }, HUNG_RUN_MS);

  it("manages the check-slots tmpfs volume, keeper container, failures, race, and host run limit sentence", () => {
    const { result, calls } = runRunner({ count: 2 }), lines = calls.split("\n"), slots = `herdr-ci-${shortHost}-check-slots`;
    expect(result.status).toBe(0);
    const vol = lines.indexOf(`docker volume create --driver local --opt type=tmpfs --opt device=tmpfs --opt o=size=1m,mode=0755,uid=0,gid=0 ${slots}`);
    const keepers = lines.map((call, index) => ({ call, index })).filter(({ call }) => call.startsWith("docker run -d "));
    const removed = lines.indexOf(`docker rm ${slots}`);
    expect(vol).toBeGreaterThanOrEqual(0);
    expect(keepers.map(({ call }) => call)).toEqual([`docker run -d --rm --name ${slots} --network none --security-opt no-new-privileges --cap-drop ALL --user 0:0 -v ${slots}:/check-slots --entrypoint sleep herdr-ci-runner:local infinity`]);
    expect(removed).toBeGreaterThan(vol); expect(removed).toBeLessThan(keepers[0]!.index);
    const ports = Array.from({ length: ticketPorts(DEFAULT_LOCK_PORT, MAX_RUNS_LIMIT, MAX_RUNS_LIMIT).at(-1)! - DEFAULT_LOCK_PORT + 1 }, (_, i) => DEFAULT_LOCK_PORT + i);
    const made = lines.map((call, index) => ({ call, index })).filter(({ call }) => call.startsWith(`docker exec ${slots} sh -c `));
    expect(made).toHaveLength(3);
    for (const { call } of made) {
      expect(call).toContain('cd /check-slots && [ "$(stat -c %u:%a .)" = 0:755 ] && [ "$(stat -f -c %T .)" = tmpfs ] || exit 1');
      expect(call).toContain('for file; do : >> "$file" || exit 1; done; chmod 0666 "$@"');
      expect(call.endsWith(` sh ${ports.join(" ")}`)).toBe(true);
    }
    expect(made[0]!.index).toBeGreaterThan(keepers[0]!.index);
    expect(made[0]!.index).toBeLessThan(lines.findIndex((c) => c.includes("registration-token")));
    const runners = lines.map((call, index) => ({ call, index })).filter(({ call }) => runnerRun.test(call));
    expect(runners).toHaveLength(2);
    for (const { call } of runners) { expect(call).toContain(` -v ${slots}:/check-slots `); expect(call).toContain(" -e CHECK_SLOTS_DIR=/check-slots "); }
    expect(Math.max(...made.map(({ index }) => index))).toBeLessThan(Math.max(...runners.map(({ index }) => index)));
    const stopped = lines.indexOf(`docker stop -t 5 ${slots}`);
    expect(stopped).toBeGreaterThan(Math.max(...lines.map((c, i) => (/^docker (stop -t 30|network rm) /.test(c) ? i : -1))));
    expect(lines.indexOf(`docker stop -t 5 herdr-ci-${shortHost}-net`)).toBeGreaterThan(stopped);

    for (const mode of ["no-volume", "fail"] as const) {
      const r = runRunner({ count: 2, slots: mode });
      expect([r.result.status, r.result.stderr.includes("cannot set up the check slots"), r.calls.includes("registration-token"), /docker network (inspect|create)/.test(r.calls), runnerRuns(r.calls), r.calls.split("\n").filter((c) => c.startsWith("docker run -d ")).length])
        .toEqual([2, true, false, false, [], mode === "no-volume" ? 0 : 1]);
      expect(r.calls).toMatch(/docker rm -f herdr-ci-\S+-check-slots\n/);
    }
    const fl = runRunner({ slots: "fail-later" });
    expect([fl.result.status, fl.calls.includes("registration-token"), /docker network (inspect|create)/.test(fl.calls), runnerRuns(fl.calls)]).toEqual([1, false, false, []]);
    expect(fl.result.stderr).toMatch(/\[herdr-ci-\S+-1\] could not make the check slots in herdr-ci-\S+-check-slots; retrying in 30s/);

    const race = runRunner({ slots: "started-elsewhere" }), rLines = race.calls.split("\n"), mIdx = rLines.findIndex((c) => c.startsWith("docker exec "));
    expect([race.result.status, rLines.map((c, i) => (/^docker container inspect .*-check-slots$/.test(c) ? i : -1)).filter((i) => i >= 0 && i < mIdx).length, rLines.filter((c) => c.startsWith("docker exec ")).length, rLines.filter((c) => c.startsWith("docker run -d ")).length, runnerRuns(race.calls).length])
      .toEqual([0, 4, 2, 1, 1]);

    const limits = (envFile?: "present" | "twice" | "shards") => {
      const r = runRunner(envFile ? { envFile } : {}); expect(r.result.status).toBe(0);
      const call = runnerRuns(r.calls)[0]!;
      return { call, limit: / -e CHECK_SLOTS_MAX_RUNS=(\S+) /.exec(call)?.[1], sentence: / -e CHECK_HOST_MAX_RUNS=(.+?) (?:-e CHECK_SLOTS_MAX_RUNS=|--env-file |herdr-ci-runner:local$)/.exec(call)?.[1] };
    };
    expect([limits("present").limit, limits("twice").limit, limits("shards").call.includes("CHECK_SLOTS_MAX_RUNS"), limits().call.includes("CHECK_SLOTS_MAX_RUNS")]).toEqual(["6", "5", false, false]);
    for (const { call, sentence } of [limits("present"), limits()]) {
      expect(sentence).toContain("/check-slots"); expect(call).toContain(" -e CHECK_SLOTS_DIR=/check-slots ");
      const bef: Record<string, string | undefined> = { CHECK_MAX_RUNS: "6", CHECK_HOST_MAX_RUNS: sentence };
      applyHostLimits(bef); expect(() => maxRuns(bef, 32)).toThrow(`not "${sentence}"`);
    }
  }, 60_000);

  it.skipIf(process.platform !== "linux")("refreshes host git/Bun caches, handles --no-cache, failures, default branches, isolation, and eviction", () => {
    withTempDirSync("herdr-runner-cache-", (cacheHome) => {
      const r = runRunner({ count: 2, cacheHome }), lines = r.calls.split("\n");
      const cacheDir = join(cacheHome, "ovis-ci-runner/owner/repo"), mirror = join(cacheDir, "git/repo.git");
      expect(r.result.status).toBe(0);
      const setup = lines.find((c) => c.includes(" config remote.origin.url "))!.match(/^git -C (\S+) /)![1]!;
      expect([setup.startsWith(join(cacheDir, "git/.new-")), existsSync(join(mirror, "objects")), existsSync(setup)]).toEqual([true, true, false]);
      expect(lines).toContain(`git -C ${setup} config remote.origin.url https://github.com/owner/repo.git`);
      for (const s of ["gc.pruneExpire never", "gc.auto 0", "maintenance.auto false", "fetch.unpackLimit 1"]) expect(lines).toContain(`git -C ${setup} config ${s}`);
      expect(lines.filter((c) => c.includes("remote.origin.fetch")).map((c) => c.split(" ").at(-1))).toEqual(["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"]);
      const fetched = lines.findIndex((c) => c.startsWith(`git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 -C ${mirror} fetch `));
      const runners = lines.map((call, index) => ({ call, index })).filter(({ call }) => runnerRun.test(call));
      expect([fetched >= 0, runners.length]).toEqual([true, 2]);
      for (const { call, index } of runners) {
        expect(index).toBeGreaterThan(fetched);
        expect(call).toContain(`-v ${cacheDir}:/cache:ro `);
        expect(call).toContain("-e GIT_ALTERNATE_OBJECT_DIRECTORIES=/cache/git/repo.git/objects ");
        expect(call.match(/-v \S+/g)).toEqual([expect.stringMatching(/^-v herdr-ci-\S+-check-slots:\/check-slots$/), `-v ${cacheDir}:/cache:ro`]);
        expect(call).toContain("--security-opt no-new-privileges --cap-drop ALL --pids-limit 8192 ");
        expect(call).toEndWith(" herdr-ci-runner:local");
      }
      expect([readlinkSync(join(cacheDir, "bun/current")), readdirSync(join(cacheDir, "bun", lockBlob))]).toEqual([lockBlob, ["package@1.0.0"]]);

      // cache build hardening
      const builds = lines.filter((c) => cacheBuild.test(c));
      expect(builds).toHaveLength(1);
      expect(builds[0]).toMatch(/^docker run --rm --init --name /);
      for (const n of ["--security-opt no-new-privileges --cap-drop ALL --pids-limit 8192 ", `-e COMMIT=${commitSha} `, "bun install --frozen-lockfile --ignore-scripts"]) expect(builds[0]).toContain(n);
      expect(builds[0]).toMatch(/-v \S+\/git\/repo\.git:\/cache\/git\/repo\.git:ro /);
      expect([builds[0]!.includes("--network"), builds[0]!.includes("docker.sock")]).toEqual([false, false]);

      // per-repo separation & mismatched mirror reset
      const other = runRunner({ cacheHome, repo: "other/repo" });
      expect([other.result.status, runnerRuns(other.calls)[0]!.match(/-v (\S+):\/cache:ro/)![1], other.calls.includes("config remote.origin.url https://github.com/other/repo.git")]).toEqual([0, join(cacheHome, "ovis-ci-runner/other/repo"), true]);
      writeFileSync(join(mirror, "config.remote.origin.url"), "https://github.com/someone/else.git\n");
      const reset = runRunner({ cacheHome });
      expect([reset.result.stderr.includes("does not mirror https://github.com/owner/repo.git"), readFileSync(join(mirror, "config.remote.origin.url"), "utf8")]).toEqual([true, "https://github.com/owner/repo.git\n"]);
    });

    const noCache = runRunner({ args: ["--no-cache"] });
    expect([noCache.result.status, noCache.calls.includes("git "), noCache.calls.includes("/cache"), runnerRuns(noCache.calls).length]).toEqual([0, false, false, 1]);

    // fetch/build failure backoff + crash backoff (137/139) + non-main default branch + missing default branch + bad cache dir/repo + 1h eviction
    withTempDirSync("herdr-runner-cache-", (cacheHome) => {
      const unf = runRunner({ cacheHome, gitFetchExitCode: 1 });
      expect([unf.result.status, unf.result.stderr.includes("[cache] could not refresh the git mirror"), unf.calls.split("\n").filter((c) => cacheBuild.test(c)), runnerRuns(unf.calls).length]).toEqual([0, true, [], 1]);
      const f1 = runRunner({ cacheHome, cacheBuildExitCode: 1 }), bun = join(cacheHome, "ovis-ci-runner/owner/repo/bun");
      expect([f1.result.status, f1.result.stderr.includes("[cache] could not build the Bun cache"), f1.calls.split("\n").filter((c) => cacheBuild.test(c)).length, readdirSync(bun)]).toEqual([0, true, 1, [`.failed-${lockBlob}`]]);
      expect(runRunner({ cacheHome }).calls.split("\n").filter((c) => cacheBuild.test(c))).toEqual([]);
      const past = new Date(Date.now() - 31 * 60_000); utimesSync(join(bun, `.failed-${lockBlob}`), past, past);
      expect([runRunner({ cacheHome }).calls.split("\n").filter((c) => cacheBuild.test(c)).length, readdirSync(bun).sort()]).toEqual([1, [lockBlob, "current"]]);
      for (const status of [137, 139]) {
        rmSync(join(cacheHome, "ovis-ci-runner"), { recursive: true, force: true });
        expect([runRunner({ cacheHome, cacheBuildExitCode: status }).result.status, readdirSync(bun)]).toEqual([0, [`.failed-${lockBlob}`]]);
      }
    });

    withTempDirSync("herdr-runner-cache-", (cacheHome) => {
      const r = runRunner({ cacheHome, defaultBranch: "stable", branches: ["main", "stable"] });
      expect([r.result.status, r.calls.split("\n").find((c) => cacheBuild.test(c))?.includes(`-e COMMIT=${otherCommit} `), readlinkSync(join(cacheHome, "ovis-ci-runner/owner/repo/bun/current"))]).toEqual([0, true, otherLock]);
    });
    for (const gh of [{ defaultBranch: "fail" }, { defaultBranch: "" }, { defaultBranch: "stable", branches: ["main"] }]) {
      withTempDirSync("herdr-runner-cache-", (cacheHome) => {
        const r = runRunner({ cacheHome, ...gh });
        expect([r.result.status, r.result.stderr.includes("[cache] could not refresh the git mirror"), r.calls.split("\n").filter((c) => cacheBuild.test(c)), existsSync(join(cacheHome, "ovis-ci-runner/owner/repo/bun/current")), runnerRuns(r.calls).length]).toEqual([0, true, [], false, 1]);
      });
    }
    withTempDirSync("herdr-runner-cache-", (cacheHome) => {
      writeFileSync(join(cacheHome, "ovis-ci-runner"), "not a directory");
      for (const r of [runRunner({ cacheHome }), runRunner({ repo: "owner/../escape" })]) {
        expect([r.result.status, r.result.stderr.includes("[cache]"), r.calls.includes("/cache:ro"), runnerRuns(r.calls).length]).toEqual([0, true, false, 1]);
      }
    });
    withTempDirSync("herdr-runner-cache-", (cacheHome) => {
      const bun = join(cacheHome, "ovis-ci-runner/owner/repo/bun"), hoursAgo = new Date(Date.now() - 2 * 3_600_000);
      for (const v of ["replaced-earlier", "replaced-now"]) { mkdirSync(join(bun, v), { recursive: true }); utimesSync(join(bun, v), hoursAgo, hoursAgo); }
      spawnSync("ln", ["-s", "replaced-now", join(bun, "current")]);
      expect([runRunner({ cacheHome }).result.status, readlinkSync(join(bun, "current")), readdirSync(bun).sort()]).toEqual([0, lockBlob, [lockBlob, "current", "replaced-now"]]);
    });
  }, 60_000);

  it.skipIf(process.platform !== "linux")("handles hung cache refreshes (--cache-wait, SIGTERM, and stubborn children)", async () => {
    for (const hang of ["fetch", "build"] as const) {
      const r = await runRunnerUntilHung({ hang, args: ["--cache-wait", "1"] }, null);
      expect([r.ended, r.stderr.includes("[cache] the caches are not ready after 1s"), r.calls.includes("registration-token"), runnerRuns(r.calls).length, r.stuck]).toEqual([0, true, true, 1, ""]);
      await withTempDir("herdr-runner-cache-", async (cacheHome) => {
        const s = await runRunnerUntilHung({ hang, cacheHome }, "SIGTERM", STOP_AT_ONCE_MS);
        expect([s.ended, s.calls.includes("registration-token"), s.stuck]).toEqual([143, false, ""]);
        if (hang === "build") expect(readdirSync(join(cacheHome, "ovis-ci-runner/owner/repo/bun")).filter((n) => n.startsWith(".failed-"))).toEqual([]);
      });
    }
    for (const [hang, stubborn] of [["fetch", true], ["fetch", "helper"], ["ls-remote", true], ["build", true]] as const) {
      const s = await runRunnerUntilHung({ hang, stubborn }, "SIGTERM");
      expect([s.ended, s.stuck]).toEqual([143, ""]);
      if (hang === "build") expect(s.calls.split("\n").filter((c) => /^docker \S+ .*herdr-ci-.+-cache\b/.test(c)).at(-1)).toMatch(/^docker rm -f herdr-ci-.+-cache$/);
    }
  }, 6 * HUNG_RUN_MS);

  describe("the offer gate", () => {
    const peer = (slot: number, labels = "self-hosted-ovis", worker = false, age?: number): Peer => ({ name: `herdr-ci-${shortHost}-${slot}`, labels, worker, age });
    const pool = (labels: string, repo = "owner/repo") => `https://github.com/${repo} ${labels}`;

    async function expectHeldThenStarts(opts: RunnerOptions, waitRe: RegExp, releaseFn: (r: ReturnType<typeof launchRunner>) => void, checkAfter?: (r: ReturnType<typeof launchRunner>) => void) {
      const runner = launchRunner(opts);
      try {
        await runner.until(waitRe, "saw hold", runner.stderr);
        expect(runner.calls()).not.toContain("registration-token");
        releaseFn(runner);
        expect(await runner.ended()).toBe(0);
        expect(runnerRuns(runner.calls())).toHaveLength(1);
        checkAfter?.(runner);
      } finally { await runner.stop(); }
    }

    it("bypasses gate when off, ignores other pools/repos/keeper, handles PSI off, and validates thresholds/poll/dir", () => {
      const off = runRunner({ count: 2, psi: { cpu: "99.00", memory: "99.00" }, peers: [peer(9)] });
      expect([off.result.status, runnerRuns(off.calls).length, off.calls.includes("docker top"), off.result.stderr.includes("waiting for room")]).toEqual([0, 2, false, false]);
      for (const peers of [[peer(9, "self-hosted-ovis-main"), { name: `herdr-ci-${shortHost}-check-slots`, labels: "" }], [{ ...peer(9), name: `herdr-ci-${shortHost}-appb-9`, repo: "owner/app" }]]) {
        const r = runRunner({ count: 1, offer: true, peers });
        expect([r.result.status, r.result.stderr.includes("waiting for room"), runnerRuns(r.calls).length]).toEqual([0, false, 1]);
      }
      const noPsi = runRunner({ count: 1, offer: true, envFile: "offer", psi: "absent" });
      expect([noPsi.result.status, noPsi.result.stderr.split("[offer] PSI is off on this host").length, runnerRuns(noPsi.calls).length]).toEqual([0, 2, 1]);
      const okEf = runRunner({ envFile: "offer" });
      expect([okEf.result.status, okEf.result.stderr.includes("refused line"), runnerRuns(okEf.calls).length]).toEqual([0, false, 1]);
      const badEf = runRunner({ envFile: "offer-refused" });
      expect([badEf.result.status, badEf.result.stderr.includes("refused line(s): 2,3\n"), badEf.result.stderr.includes("CHECK_HOST_OFFER_DISK"), badEf.calls.includes("docker run")]).toEqual([2, true, false, false]);
      const zero = runRunner({ count: 1, offer: true, envFile: "offer-zero" });
      expect([zero.result.status, zero.result.stderr.includes("CHECK_HOST_OFFER_CPU_PSI must be 1 or more"), zero.calls.includes("registration-token")]).toEqual([2, true, false]);
      for (const poll of ["0", "x"]) {
        const r = runRunner({ offer: true, offerPoll: poll });
        expect([r.result.status, r.result.stderr.includes("OVIS_RUNNER_OFFER_POLL"), r.calls]).toEqual([2, true, ""]);
      }
      const badDir = runRunner({ offer: true, offerDir: "/proc/1/nope" });
      expect([badDir.result.status, badDir.result.stderr.includes("OVIS_RUNNER_OFFER_DIR")]).toEqual([2, true]);
    }, 30_000);

    it("holds slots for idle peer, young job, PSI pressure, recent start, peer claim, unwritable dir, and skips reserved slots", async () => {
      const copy = (w = false) => ({ ...peer(9, "self-hosted-ovis", w), name: `herdr-ci-${shortHost}-pr-9` });
      await expectHeldThenStarts(
        { count: 1, offer: true, offerPause: undefined, peers: [copy()] },
        /waiting for room on this host: the runner herdr-ci-\S+-pr-9 of this pool is idle/,
        (r) => { expect(r.stderr()).toContain(`[herdr-ci-${shortHost}-1] waiting for room on this host`); expect(runnerRuns(r.calls())).toEqual([]); writePeers(r.peers, [copy(true)]); },
        (r) => { expect(r.stderr()).toContain(`[herdr-ci-${shortHost}-1] there is room on this host: starting a runner`); expect(r.calls()).toContain("docker top herdr-ci-"); },
      );

      await expectHeldThenStarts(
        { count: 1, offer: true, offerPause: "30", peers: [peer(9, "self-hosted-ovis-main", true, 5)] },
        /waiting for room on this host: a job started on this host \d+s ago, less than 30s/,
        (r) => writePeers(r.peers, [peer(9, "self-hosted-ovis-main", true, 3600)]),
      );

      await expectHeldThenStarts(
        { count: 1, offer: true, offerPause: undefined, envFile: "offer", psi: { cpu: "50.00", memory: "1.00" } },
        /waiting for room on this host: CPU pressure is 50\.00% \(this host's limit is under 10%\)/,
        (r) => {
          writeFileSync(join(r.tempDir, "psi/cpu"), "some avg10=9.99 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
          writeFileSync(join(r.tempDir, "psi/memory"), "some avg10=4.99 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
        },
      );
      const mem = launchRunner({ count: 1, offer: true, offerPause: undefined, envFile: "offer", psi: { cpu: "0.00", memory: "5.01" } });
      try { await mem.until(/waiting for room on this host: memory pressure is 5\.01% \(this host's limit is under 5%\)/, "mem", mem.stderr); expect(mem.calls()).not.toContain("registration-token"); }
      finally { await mem.stop(); }

      await withTempDir("herdr-runner-offer-state-", async (offerDir) => {
        const stamp = join(offerDir, `offer-${shortHost}.started`);
        writeFileSync(stamp, `${Math.floor(Date.now() / 1000) + 3600}\n`);
        await expectHeldThenStarts({ count: 1, offer: true, offerPause: "30", offerDir }, /waiting for room on this host: this host started a runner \d+s ago, less than 30s/, () => writeFileSync(stamp, `${Math.floor(Date.now() / 1000) - 3600}\n`));
      });

      await withTempDir("herdr-runner-offer-state-", async (offerDir) => {
        const claim = join(offerDir, `offer-${shortHost}.claim.herdr-ci-${shortHost}-pr-7`), stale = join(offerDir, `offer-${shortHost}.claim.herdr-ci-${shortHost}-pr-9`);
        writeFileSync(claim, `${pool("self-hosted-ovis")}\n`);
        writeFileSync(join(offerDir, `offer-${shortHost}.claim.herdr-ci-${shortHost}-pr-8`), `${pool("self-hosted-ovis-main")}\n`);
        writeFileSync(join(offerDir, `offer-${shortHost}.claim.herdr-ci-${shortHost}-pr-6`), `${pool("self-hosted-ovis", "owner/app")}\n`);
        writeFileSync(stale, `${pool("self-hosted-ovis")}\n`); utimesSync(stale, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
        await expectHeldThenStarts(
          { count: 1, offer: true, offerPause: undefined, offerDir, peers: [] },
          /waiting for room on this host: the slot herdr-ci-\S+-pr-7 of this pool is starting its runner/,
          (r) => writePeers(r.peers, [{ ...peer(7, "self-hosted-ovis", true), name: `herdr-ci-${shortHost}-pr-7` }]),
          () => expect([existsSync(claim), existsSync(stale), existsSync(join(offerDir, `offer-${shortHost}.claim.herdr-ci-${shortHost}-1`))]).toEqual([false, false, false]),
        );
      });

      await withTempDir("herdr-runner-offer-state-", async (offerDir) => {
        writeFileSync(join(offerDir, `offer-${shortHost}.lock`), ""); chmodSync(offerDir, 0o555);
        try { await expectHeldThenStarts({ count: 1, offer: true, offerPause: undefined, offerDir, peers: [] }, /waiting for room on this host: the gate cannot write its state/, () => chmodSync(offerDir, 0o755)); }
        finally { chmodSync(offerDir, 0o755); }
      });

      // reserved slot starts immediately; token fetched only after gate passes
      const resv = launchRunner({ count: 2, args: ["--reserved", "1"], offer: true, offerPause: undefined, peers: [peer(9)] });
      try {
        await resv.until(/\[herdr-ci-\S+-2\] waiting for room on this host/, "pr wait", resv.stderr);
        await resv.until(/--name herdr-ci-\S+-1 /, "reserved start", resv.calls);
        const started = runnerRuns(resv.calls());
        expect([started.length, started[0]!.includes(`--name herdr-ci-${shortHost}-1 `), started[0]!.includes("-e RUNNER_LABELS=self-hosted-ovis-main "), resv.stderr().includes(`[herdr-ci-${shortHost}-1] waiting for room`)]).toEqual([1, true, true, false]);
        writePeers(resv.peers, []); expect([await resv.ended(), runnerRuns(resv.calls()).length]).toEqual([0, 2]);
      } finally { await resv.stop(); }

      await expectHeldThenStarts(
        { count: 1, offer: true, offerPause: undefined, peers: [peer(9)] }, /waiting for room on this host/,
        (r) => { expect(r.calls()).not.toMatch(/docker network (create|inspect)/); writePeers(r.peers, []); },
        (r) => {
          const ls = r.calls().split("\n"), psCmd = `docker ps --filter name=herdr-ci-${shortHost}- --format {{.Names}}`;
          expect(ls.filter((c) => c.includes("registration-token"))).toHaveLength(1);
          expect(ls.indexOf(psCmd)).toBeGreaterThanOrEqual(0);
          expect(ls.findIndex((c) => c.includes("registration-token"))).toBeGreaterThan(ls.lastIndexOf(psCmd));
        },
      );
    }, 4 * HUNG_RUN_MS);
  });
});

describe.skipIf(process.platform === "win32")("self-hosted runner job-started hook", () => {
  it("runs a job from this repository", () => {
    expect(Bun.which("jq")).not.toBeNull();
    for (const [event, payload] of [
      ["push", { ref: "refs/heads/main" }], ["workflow_dispatch", { inputs: {} }], ["schedule", { schedule: "0 3 * * *" }],
      ["merge_group", { merge_group: { head_sha: "abc" } }], ["pull_request", { pull_request: { head: { repo: { full_name: "devswha/ovis" } } } }],
      ["pull_request_review", { pull_request: { head: { repo: { full_name: "devswha/ovis" } } } }],
      ["workflow_run", { workflow_run: { head_repository: { full_name: "devswha/ovis" } } }],
      ["issue_comment", { issue: { number: 1 }, comment: { id: 2 } }],
    ] as const) {
      const r = runJobStarted(event, payload);
      expect([r.status, r.stdout.includes("next step ran")]).toEqual([0, true]);
    }
  });
});

const isolation = probeIsolation();
if (!isolation.ok) console.warn(`job-started hook kill tests skipped: ${isolation.reason}`);

describe.skipIf(!isolation.ok)("self-hosted runner job-started hook, isolated", () => {
  const mode = isolation.ok ? isolation.mode : "namespace";
  const runHook = (eventName: string, payload: unknown, event?: Parameters<typeof runHookIsolated>[3]) => runHookIsolated(mode, eventName, payload, event);
  const fork = { pull_request: { head: { repo: { full_name: "someone/ovis" } } } };
  type Run = Awaited<ReturnType<typeof runHookIsolated>>;

  const expectKilled = (run: Run, output: "said" | "closed" = "said") => {
    expect([run.parent, run.nextStepRan, run.decoys, run.above]).toEqual(["137", false, "alive", "alive"]);
    if (output === "said") { expect(run.output).toContain("::error::"); if (mode === "namespace") expect(run.pidOne).toContain("[job-started] "); expect(run.logged).toBe(""); }
  };
  const expectBlocked = (run: Run) => { expect([run.hook, run.parent, run.nextStepRan, run.decoys, run.above]).toEqual(["blocked", "running", false, "alive", "alive"]); expect(run.output).toContain("::error::"); };
  const expectEndedAfterBlock = (run: Run) => { expect(run.output).toContain("this hook blocks (pid "); expect([run.hook, run.parent, run.nextStepRan, run.decoys, run.above]).toEqual(["ended", "0", false, "alive", "alive"]); };

  it("refuses a job carrying another repository's code before it runs", async () => {
    const named = (fullName: unknown) => ({ pull_request: { head: { repo: { full_name: fullName } } } });
    for (const [ev, p] of [
      ["pull_request", fork], ["pull_request_target", fork], ["pull_request_review", fork], ["pull_request_review_comment", fork],
      ["pull_request", { pull_request: { head: { repo: null } } }], ["workflow_run", { workflow_run: { head_repository: { full_name: "someone/ovis" } } }],
      ["workflow_run", { workflow_run: { head_repository: null } }],
      ...["Devswha/Ovis", "devswha/ovis ", "devswha/\u043evis", "devswha/ovis\u200b", "devswha/ovis\n", 12345, { name: "devswha/ovis" }].map((n) => ["pull_request", named(n)] as const),
    ] as const) expectKilled(await runHook(ev, p));
  }, 60_000);

  it("refuses a job it cannot check: fails closed on an unreadable or broken event", async () => {
    const forkless = { ref: "refs/heads/main" };
    for (const ev of [
      { path: "missing" }, { path: "directory" }, { path: "unset" }, { raw: "" }, { raw: '{"pull_request": {"head":' }, { raw: "not json" },
      { raw: "[]" }, { raw: '"devswha/ovis"' }, { raw: '{"pull_request": "someone/ovis"}' }, { raw: `${JSON.stringify(fork)}\n${JSON.stringify(forkless)}` },
      { repository: "unset" }, { noJq: true }, { path: "missing", closedOutput: true }, { path: "unset", closedOutput: true }, { repository: "unset", closedOutput: true },
    ] as const) expectKilled(await runHook("push", forkless, ev), "closedOutput" in ev ? "closed" : "said");
  }, 60_000);

  it("refuses an event that must name its head repository and does not, never taking it for this one's", async () => {
    for (const [ev, p] of [
      ["pull_request", {}], ["pull_request", { pull_request: {} }], ["pull_request", { action: "opened", number: 1 }],
      ["pull_request_target", {}], ["pull_request_review", {}], ["pull_request_review_comment", {}],
      ["workflow_run", {}], ["workflow_run", { workflow_run: {} }], ["issue_comment", {}], ["issue_comment", { comment: { id: 2 } }], ["", { ref: "refs/heads/main" }],
    ] as const) expectKilled(await runHook(ev, p));
  }, 60_000);

  it("proves its parent the worker through ps where there is no /proc, as on the Mac", async () => {
    const run = await runHook("pull_request", fork, { ps: "procps" });
    expect([run.parent, run.nextStepRan, run.decoys, run.above]).toEqual(["137", false, "alive", "alive"]);
    expect(run.output).toContain("::error::"); expect(run.psCalls).not.toBe(""); expect(run.logged).toContain("-t ovis-runner-guard");
  }, 60_000);

  it("blocks and kills nothing when its parent is not proven to be the worker", async () => {
    const runs = await Promise.all(([
      { parent: "named:systemd" }, { parent: "named:Runner.Worker2" }, { parent: "named:Runner.Worke" },
      { parent: "nested" }, { parent: "renamed" }, { parent: "posing" }, { ps: "fails" }, { ps: "silent" }, { ps: "lookalike" },
    ] as const).map((ev) => runHook("pull_request", fork, ev)));
    for (const r of runs) expectBlocked(r);
  }, 60_000);

  it("kills nothing when its parent ends before the refusal, whatever adopted it, and ends", async () => {
    expectEndedAfterBlock(await runHook("pull_request", fork, { parent: "gone" }));
  }, 60_000);

  it("ends a block once the parent it started under is gone, killing nothing", async () => {
    expectEndedAfterBlock(await runHook("pull_request", fork, { parent: "leaves" }));
  }, 60_000);
});

describe.skipIf(process.platform === "win32")("build cache promotion", () => {
  const key = "a".repeat(64), slot = "herdr-ci-host-3";
  interface PromoteGh { event?: string; branch?: string; headRepo?: string; actor?: string; author?: string; prSha?: string; runner?: string; status?: string; fail?: boolean; runnerId?: number; jobStarted?: number; registered?: number | null; container?: "none" | "created" | "stopped" | "younger" | "changes"; older?: "claim" | "tar"; linked?: "marker" | "claim" | "tar" }
  interface PromoteOpts { gh?: PromoteGh; build?: "files" | "link" | "sealed"; writer?: string; junkSlot?: false | "claim" | "tar"; used?: boolean; claim?: string; extraClaims?: number; ownManifest?: boolean; later?: string[]; ageSlotHoldoff?: boolean; thenGh?: PromoteGh }

  function promote(o: PromoteOpts = {}) {
    const { gh = {}, build = "files", writer = "devswha", junkSlot = false, used = false, claim = "7 1\n", extraClaims = 0, ownManifest = false, later = [], ageSlotHoldoff = false, thenGh } = o;
    const dir = mkdtempSync(join(tmpdir(), "herdr-build-cache-promote-test-"));
    try {
      const bin = join(dir, "bin"), root = join(dir, "root"), outboxes = join(dir, "outboxes"), outbox = join(outboxes, slot), dist = join(dir, "dist");
      for (const p of [bin, join(root, "entries"), outbox]) mkdirSync(p, { recursive: true });
      writeFiles(dist, { "index.html": "<p>", "assets/a.js": "a", ...(ownManifest ? { ".manifest": "the app's own" } : {}) });
      if (build === "link") symlinkSync("/etc/hostname", join(dist, "leak"));
      if (build === "sealed") chmodSync(join(dist, "assets"), 0o555);
      spawnSync("tar", ["-cf", join(outbox, `${key}.tar`), "-C", dist, "."]);
      if (build === "sealed") { writeFileSync(join(dir, "secret"), "s"); spawnSync("tar", ["--mode=0000", "-rf", join(outbox, `${key}.tar`), "-C", dir, "./secret"]); chmodSync(join(dist, "assets"), 0o755); }
      writeFileSync(join(outbox, `${key}.claim`), claim);
      for (let i = 0; i < extraClaims; i++) { const other = String(i).padStart(64, "e"); spawnSync("tar", ["-cf", join(outbox, `${other}.tar`), "-C", dist, "."]); writeFileSync(join(outbox, `${other}.claim`), "7 1\n"); }
      if (junkSlot === "claim") mkdirSync(join(outboxes, "herdr-ci-host-1", `${"b".repeat(64)}.claim`), { recursive: true });
      if (junkSlot === "tar") {
        const jx = join(outboxes, "herdr-ci-host-1", `${"b".repeat(64)}.tar`, "x");
        writeFiles(jx, { f: "" }); chmodSync(jx, 0o000);
        writeFileSync(join(outboxes, "herdr-ci-host-1", `${"b".repeat(64)}.claim`), "7 1\n");
      }
      if (used) { mkdirSync(join(root, "entries/3", "c".repeat(64)), { recursive: true }); writeFileSync(join(outbox, `used-${"c".repeat(64)}`), ""); symlinkSync("/etc/hostname", join(outbox, `used-${"d".repeat(64)}`)); }
      const sha = "5".repeat(40);
      const answer = (g: PromoteGh) => {
        if (g.fail) writeFileSync(join(dir, "fail"), ""); else rmSync(join(dir, "fail"), { force: true });
        let started = g.container === "younger" ? Date.now() + 3_600_000 : Date.UTC(2026, 10, 10, 12, 0, 0) + 123;
        if (g.linked === "marker") {
          for (const [i, f] of [`${key}.claim`, `${key}.tar`].entries()) linkSync(join(outbox, f), join(outbox, `used-${String(i + 1).repeat(64)}`));
          started = Math.ceil(statSync(join(outbox, `${key}.claim`)).ctimeMs) + 20;
          while (Date.now() < started + 20);
        } else if (g.linked) linkSync(join(outbox, `${key}.${g.linked}`), join(outbox, "spare"));
        if (g.container === "none") rmSync(join(dir, "container"), { force: true });
        else if (g.container === "created") writeFileSync(join(dir, "container"), "c1 false 0001-01-01T00:00:00Z\n");
        else writeFileSync(join(dir, "container"), `c1 ${g.container !== "stopped"} ${new Date(started).toISOString()}\n`);
        if (g.container === "changes") writeFileSync(join(dir, "next-container"), `c2 true ${new Date(started + 30_000).toISOString()}\n`); else rmSync(join(dir, "next-container"), { force: true });
        if (g.older) writeFileSync(join(dir, "older"), `${g.older} ${((started - 1) / 1000).toFixed(3)}\n`); else rmSync(join(dir, "older"), { force: true });
        const reg = g.registered === undefined ? 31 : g.registered;
        const jobStarted = new Date(Math.floor(started / 1000) * 1000 + (g.jobStarted ?? 10) * 1000).toISOString().replace(/\.\d+Z$/, "Z");
        for (const [n, v] of Object.entries({
          jobs: { jobs: [{ runner_name: g.runner ?? slot, status: g.status ?? "in_progress", runner_id: g.runnerId ?? 31, started_at: jobStarted }] },
          runners: { runners: [{ name: "herdr-ci-host-9", id: 9 }, ...(reg === null ? [] : [{ name: slot, id: reg }])] },
          run: { event: g.event ?? "pull_request", head_branch: g.branch ?? "feature", head_sha: sha, head_repository: { full_name: g.headRepo ?? "owner/repo" }, triggering_actor: { login: g.actor ?? "devswha" }, pull_requests: [{ number: 5 }] },
          pull: { user: { login: g.author ?? "devswha" }, head: { sha: g.prSha ?? sha } },
        })) writeFileSync(join(dir, `${n}.json`), JSON.stringify(v));
      };
      answer(gh);
      writeStub(bin, "gh", `echo "$2" >> "\${0%/bin/gh}/gh.log"\n[ -e "\${0%/bin/gh}/fail" ] && exit 1
case "$2" in
  repos/owner/repo/actions/runs/7/attempts/[12]/jobs*) cat "\${0%/bin/gh}/jobs.json"; if [ -e "\${0%/bin/gh}/next-container" ]; then mv "\${0%/bin/gh}/next-container" "\${0%/bin/gh}/container"; fi ;;
  repos/owner/repo/actions/runners) cat "\${0%/bin/gh}/runners.json" ;;
  repos/owner/repo/actions/runs/7) cat "\${0%/bin/gh}/run.json" ;;
  repos/owner/repo/pulls/5) cat "\${0%/bin/gh}/pull.json" ;;
  repos/owner/repo) echo main ;;
  *) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac\n`);
      writeStub(bin, "docker", '[ "$1 $2" = "container inspect" ] && [ -f "${0%/bin/docker}/container" ] || { echo "Error: No such container" >&2; exit 1; }\ncat "${0%/bin/docker}/container"\n');
      writeStub(bin, "stat", 'if [ "$1 $2" = "-c %.3Z" ] && [ -f "${0%/bin/stat}/older" ]; then read -r w at < "${0%/bin/stat}/older"; case "$3" in *."$w") echo "$at"; exit 0 ;; esac; fi\nPATH="${PATH#*:}" exec stat "$@"\n');
      const pass = () => spawnSync("bash", [promoteScript, "owner/repo", root, outboxes, writer, "2048", ...(junkSlot ? ["herdr-ci-host-1"] : []), slot], { encoding: "utf8", env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) } });
      const result = pass(), callsBefore: number[] = [];
      later.forEach((again, i) => {
        const other = String(i).padStart(64, "f");
        spawnSync("tar", ["-cf", join(outbox, `${other}.tar`), "-C", dist, "."]); writeFileSync(join(outbox, `${other}.claim`), again);
        callsBefore.push(existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8").split("\n").filter(Boolean).length : 0);
        if (thenGh) answer(thenGh);
        if (ageSlotHoldoff) { const old = new Date(Date.now() - 20 * 60_000); for (const n of readdirSync(join(outboxes, ".refused")).filter((x) => x.startsWith("slot-"))) utimesSync(join(outboxes, ".refused", n), old, old); }
        pass();
      });
      const runs = readdirSync(join(root, "entries")), entry = join(root, "entries/7", key);
      return {
        status: result.status, stderr: result.stderr, outbox: readdirSync(outbox), runs,
        entries: runs.flatMap((r) => readdirSync(join(root, "entries", r)).map((n) => `${r}/${n}`)),
        manifest: existsSync(join(entry, ".manifest")) ? readFileSync(join(entry, ".manifest"), "utf8") : null,
        used: existsSync(join(root, "used")) ? readdirSync(join(root, "used")) : [],
        ghCalls: existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8").split("\n").filter(Boolean) : [],
        callsBefore,
      };
    } finally { spawnSync("chmod", ["-R", "u+rwX", dir]); rmSync(dir, { recursive: true, force: true }); }
  }

  it("admits trusted PR and push builds, survives junk slots, stamps used markers, and caps claims per pass", () => {
    const pr = promote();
    expect([pr.status, pr.entries, pr.manifest, pr.outbox]).toEqual([0, [`7/${key}`], `${sha256("a")}  ./assets/a.js\n${sha256("<p>")}  ./index.html\n`, [`judged-${key}`]]);
    expect(promote({ gh: { event: "push", branch: "main", actor: "someone" } }).entries).toEqual([`7/${key}`]);
    for (const junkSlot of ["claim", "tar"] as const) { const r = promote({ junkSlot }); expect([r.status, r.entries]).toEqual([0, [`7/${key}`]]); }
    const used = promote({ used: true });
    expect([used.used, used.outbox]).toEqual([["c".repeat(64)], [`judged-${key}`]]);
    const capped = promote({ extraClaims: 5 });
    expect([capped.entries.length, capped.ghCalls.filter((c) => c.includes("/jobs")).length, capped.outbox.filter((n) => !n.startsWith("judged-")), capped.outbox.length]).toEqual([1, 1, [], 6]);
  }, 30_000);

  it("caches refusals and slot holdoffs without letting stale runs, errors, or foreign slots poison trusted runs", () => {
    const rSame = promote({ gh: { author: "someone" }, later: ["7 1\n", "7 1\n", "7 1\n"] });
    expect([rSame.runs, rSame.callsBefore[0]! > 0, rSame.ghCalls.length, rSame.outbox.filter((n) => !n.startsWith("judged-"))]).toEqual([[], true, rSame.callsBefore[0], []]);
    const rSlot = promote({ gh: { author: "someone" }, later: ["8 1\n", "9 1\n", "7 2\n"] });
    expect([rSlot.runs, rSlot.ghCalls.length]).toEqual([[], rSlot.callsBefore[0]]);
    const rMem = promote({ gh: { author: "someone" }, later: ["7 1\n"], ageSlotHoldoff: true });
    expect(rMem.ghCalls).toHaveLength(rMem.callsBefore[0]!);
    const rOther = promote({ gh: { author: "someone" }, later: ["8 1\n"], ageSlotHoldoff: true });
    expect(rOther.ghCalls.length).toBeGreaterThan(rOther.callsBefore[0]!);
    expect(promote({ gh: { runner: "herdr-ci-host-9" }, later: ["7 1\n"], ageSlotHoldoff: true, thenGh: { runner: slot } }).entries).toHaveLength(1);
    const r404 = promote({ claim: "99999991 1\n", later: ["99999992 1\n", "99999993 1\n", "99999994 1\n"] });
    expect([r404.callsBefore[0], r404.ghCalls.length]).toEqual([1, 1]);
    expect(promote({ gh: { prSha: "6".repeat(40) }, later: ["7 2\n"], thenGh: {} }).entries).toHaveLength(1);
    expect(promote({ gh: { fail: true }, later: ["7 1\n"], thenGh: {} }).entries).toHaveLength(1);
    const rTrust = promote({ later: ["7 1\n"] });
    expect([rTrust.entries.length, rTrust.ghCalls.length > rTrust.callsBefore[0]!]).toEqual([2, true]);
  }, 30_000);

  it("refuses untrusted jobs, containers, pre-container/hardlinked files, stale job timestamps, wrong runner IDs, and sealed tars", () => {
    for (const opts of [
      { gh: { author: "someone" } }, { gh: { actor: "someone" } }, { gh: { prSha: "6".repeat(40) } },
      { gh: { headRepo: "fork/repo" } }, { gh: { runner: "herdr-ci-host-4" } }, { gh: { status: "completed" } },
      { gh: { event: "push", branch: "other" } }, { gh: { event: "workflow_dispatch" } },
      { writer: "" }, { build: "link" as const }, { build: "sealed" as const }, { ownManifest: true },
      { claim: `7 1${" ".repeat(100)}\n` },
    ]) {
      const r = promote(opts);
      expect([r.status, r.runs, r.outbox]).toEqual([0, [], [`judged-${key}`]]);
    }

    const moved = promote({ gh: { container: "changes" }, later: ["7 1\n"], thenGh: {} });
    expect([moved.stderr.includes("the container that built it is no longer the slot's"), moved.callsBefore[0]! > 0, moved.entries]).toEqual([true, true, [`7/${"0".padStart(64, "f")}`]]);
    for (const container of ["none", "created", "stopped"] as const) {
      const r = promote({ gh: { container } });
      expect([r.status, r.runs, r.ghCalls, r.outbox]).toEqual([0, [], [], [`judged-${key}`]]);
    }

    const left = promote({ gh: { container: "younger" }, later: ["7 1\n"], thenGh: {} });
    expect([left.stderr.includes("written before the slot's container started"), left.callsBefore[0], left.entries, left.outbox.sort()])
      .toEqual([true, 0, [`7/${"0".padStart(64, "f")}`], [`judged-${"0".padStart(64, "f")}`, `judged-${key}`].sort()]);
    for (const older of ["claim", "tar"] as const) {
      const r = promote({ gh: { older } });
      expect([r.stderr.includes("written before the slot's container started"), r.runs, r.ghCalls]).toEqual([true, [], []]);
    }

    const marked = promote({ gh: { linked: "marker" } });
    expect([marked.status, marked.runs, marked.ghCalls, marked.outbox]).toEqual([0, [], [], [`judged-${key}`]]);
    for (const linked of ["claim", "tar"] as const) {
      const r = promote({ gh: { linked } });
      expect([r.runs, r.ghCalls, r.outbox.sort()]).toEqual([[], [], [`judged-${key}`, "spare"]]);
    }

    const dead = promote({ gh: { jobStarted: -810 }, later: ["8 1\n"] });
    expect([dead.stderr.includes("started before the slot's container did"), dead.runs, dead.callsBefore[0], dead.ghCalls.length]).toEqual([true, [], 1, 1]);
    expect([promote({ gh: { jobStarted: -2 } }).runs, promote({ gh: { jobStarted: -1 } }).runs, promote({ gh: { jobStarted: 0 } }).entries]).toEqual([[], [], [`7/${key}`]]);

    const staleId = promote({ gh: { runnerId: 30 }, later: ["8 1\n"] });
    expect([staleId.runs, staleId.callsBefore[0], staleId.ghCalls.length]).toEqual([[], 2, 2]);
    const ended = promote({ gh: { registered: null }, later: ["7 1\n"], thenGh: {} });
    expect([ended.stderr.includes("no runner is registered as"), ended.entries]).toEqual([true, [`7/${"0".padStart(64, "f")}`]]);
  }, 60_000);
});
