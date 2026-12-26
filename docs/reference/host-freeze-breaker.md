# Host freeze breaker

The host freeze breaker watches for the conditions that froze this WSL2 host's
Windows desktop on 2026-12-26. When they hold, it stops the one Kookr task job
most likely responsible and tells that task why. It runs inside the Kookr
server, separate from the 60 s [resource watchdog](environment-variables.md),
and checks the host every 2 seconds.

It ships in `enforce` mode: it stops the job and tells the task. Every
incident is also written to `~/.kookr/freeze-breaker-incidents.jsonl`. Set
`KOOKR_FREEZE_BREAKER=observe` to only record incidents, including which job it
would have stopped, or `off` to disable it. All knobs are listed in
[environment-variables.md](environment-variables.md#kookr_freeze_breaker).

## What happened on 2026-12-26

Between 21:09 and 21:16 CET the Windows desktop stopped responding for several
minutes. At the time a Kookr task (`8f1c6fec`, session `kookr-640fc39e`, an
agy worker) was running a `llama-server` benchmark with a 204,800-token
context. The same host was also running eight CPU evaluation workers, headless
Chrome, and the build, type-check and test gates of a UX Dogfood Loop
iteration (task `19a8885a`). That iteration's work ran as follows:

- three `git push` pre-push gates at once, from 21:01:44 until 21:05-21:08:56;
- a fourth push gate, from 21:05:31 to 21:11:04;
- `kookr merge` until 21:13:12.

So its load overlapped the first GPU stalls, but not the longest one
(21:13:47-21:16:09).

Evidence, read after the fact:

- **The WSL2 guest kept running.** A systemd timer that fires every 61 s
  started and finished on schedule throughout (21:10:27, 21:11:28 ... 21:15:32),
  uptime was unbroken, and the benchmark finished and logged at 21:16:49. So a
  watchdog inside WSL would have been alive to act.
- **The Windows GPU stack stopped answering the guest.** The guest kernel
  logged `dxgvmb_send_sync_msg: wait_for_completion failed` at 21:10:20 and
  21:11:06, and `process_completion_packet: did not find packet to complete`
  at 21:11:30. These are the GPU paravirtualization driver (`dxgkrnl`) giving
  up on a request to Windows, then the answer arriving after the guest had
  stopped waiting. A plain `nvidia-smi` memory query with a 10 s timeout then
  held the benchmark client for about 34 s after the 100k-token request, and
  about 142 s after the 200k-token one: the call was stuck in the driver,
  where even SIGKILL waits until Windows answers.
- **The CPU was no busier than on freeze-free hours.** Load was 29.74 on 24
  vCPUs during the freeze. Twelve minutes later, with no freeze, it was 28.96
  with CPU pressure (PSI `some`) at 57%. CPU figures alone cannot tell the
  freeze apart, so the breaker never trips on them.
- **No crash was recorded.** The Windows event log has no Kernel-Power,
  WHEA, or display-driver reset (TDR) events for that window, so it was a stall
  that recovered, not a crash. The driver did reset (event 153) on 19 and 23
  December.
- **Host memory was tight.** Windows has 63.9 GiB of RAM, and `.wslconfig`
  gives WSL up to 46 GB. Twenty minutes after the freeze the WSL VM held 37.4 GiB, mostly page
  cache. The Windows pagefile has peaked at 17.8 GiB since boot. Windows,
  its desktop, browsers, and the WDDM shared GPU memory all fit in what is left.
- **The VRAM peak is unknown, not 20.7 GiB.** The benchmark's VRAM sampler
  calls `nvidia-smi`, so it recorded nothing exactly while the channel was
  stalled. The 20,749 MiB "peak" leaves out the worst moments.

**Verdict:** the freeze was the Windows GPU stack stalling under combined
oversubscription. Long 100k-200k-token GPU prefills ran while the WSL VM kept
all 24 logical CPUs busy and held most of the host's RAM. CPU starvation is a
contributing pressure, but on its own it does not explain the freeze. Two
facts rule out the explanation that the `0-15` CPU pinning left Windows 8 free
cores:

- `taskset` inside WSL pins guest vCPUs, not host cores. Hyper-V can run any
  vCPU on any host core.
- `.wslconfig` has no `processors=` line, so the VM has all 24 logical CPUs.

## What the breaker does

Every 2 s it reads `/proc/pressure/{cpu,memory,io}`, `/proc/loadavg`,
`/proc/meminfo`, `/proc/vmstat` and the server's event-loop delay, all cheap
file reads. Every 5 s it times one `nvidia-smi` memory query. Only one query
runs at a time, so a stuck call is never joined by more.

It trips on any of three conditions:

| Trip | Condition (defaults) | Job it stops |
|---|---|---|
| `gpu_channel_stall` | `nvidia-smi` unresponsive for 20 s with no timely answer in between | the task job with the GPU open (`/dev/dxg` or `/dev/nvidia*`) that has the most resident memory |
| `vram_near_spill` | free VRAM ≤ 512 MiB for 10 s | same |
| `memory_thrash` | memory PSI `full avg10` ≥ 25% for 10 s | the task job with the largest resident memory |

CPU pressure ≥ 90%, IO pressure, swap-in storms, and event-loop delay ≥ 2 s are
recorded as context in each incident, but never trip.

For GPU trips the breaker ranks GPU-holding jobs by resident memory, not by
CPU. WSL2 gives no per-process VRAM figure, and a model server keeps its
weights mapped. A model server also sits idle between requests while the
channel is stalled: both 2026-12-26 stalls fell between requests. Meanwhile a
GPU-rendering browser keeps using 25-30% CPU. Up to 8 GPU-holding candidates,
largest first, are written into the incident, so it shows what the choice was
made from.

On a trip the breaker scans processes twice, 1 s apart, to measure who is
using the CPU right now. A process can be stopped only when it carries the
`KOOKR_TASK_ID` of a task that is running. That covers detached
`setsid nohup` jobs too, because children inherit the variable.

The processes of one task are grouped into **jobs**. For a command the agent
ran, the job is the shell the agent started plus everything under it. For a
detached job, it is the job's own top process. The breaker never stops:

- an agent CLI;
- a session root (`dtach`, `tmux`);
- an MCP or language server the agent relies on;
- the Kookr server or its children;
- an audio daemon (`pipewire`, `pulseaudio`, `wireplumber`);
- anything matching `KOOKR_FREEZE_BREAKER_PROTECT`.

Processes that belong to no running task are listed in the incident, never
killed.

In `enforce` mode it stops at most one job per incident: SIGTERM to every
process in the job, SIGKILL to survivors after 5 s. Before each signal it
checks the process's start time, so a reused pid is never hit. It then types
one line into the owning task with:

- what was stopped;
- each tripped signal with its observed value and limit;
- the host's load, CPU pressure, free memory, swap and VRAM;
- the other heavy processes;
- what to change before retrying, such as waiting until `nvidia-smi` answers
  quickly, using a smaller context or batch, running one GPU job at a time, or
  running fewer workers.

If the agent is on a dialog, the line is retried for 15 minutes. After any
incident the breaker waits 2 minutes before judging again. One GPU stall
gets one job stopped: if the same stall outlasts those 2 minutes, the breaker
does not stop another GPU job. It treats a new stall as a new incident only
after `nvidia-smi` has answered in time again.

Limits worth knowing:

- Nothing measured so far shows that stopping the GPU job shortens a stall
  already under way. The Windows GPU stack may have to drain work already
  queued first. What stopping does guarantee is that the next long prefill
  never starts.
- Stalls of 30-56 s also appear in earlier benchmark runs (15 December), and
  nobody has checked whether the desktop froze then. The breaker treats every
  20 s stall as a hazard and stops the GPU job. If it stops jobs that never
  threatened the desktop, raise `KOOKR_FREEZE_BREAKER_GPU_STALL_MS` or switch
  to `observe`.
- In `observe` mode the owning task is not told anything. Only `enforce` types
  the explanation.
- If Windows freezes so hard that the WSL VM itself stops being scheduled,
  nothing inside WSL can act. On 2026-12-26 that did not happen.

## Manual host steps (operator approval needed)

The breaker cannot apply these. Each needs a `wsl --shutdown` to take effect.

1. **Leave Windows real cores.** Add `processors=20` (or 18) under `[wsl2]` in
   `C:\Users\<you>\.wslconfig`. That leaves 4 to 6 logical CPUs (2 to 3 physical
   cores) that WSL work cannot take. `KOOKR_AGENT_CPU_LIST` alone cannot do
   this.
2. **Leave Windows more RAM.** Lower `memory=46GB` to about `40GB`, so Windows,
   its desktop and WDDM's shared GPU memory keep about 24 GiB. Keep
   `autoMemoryReclaim=gradual`.
3. **Keep `KOOKR_AGENT_CPU_LIST` within the new vCPU count.** For example,
   with `processors=20`, use `0-15` (or `0-13`) so the Kookr server and the
   terminal keep spare guest vCPUs.
4. **Run heavy gates one at a time in the UX Dogfood Loop playbook.** Its
   pushes, type-checks and merges ran three at once.
5. **Fix GPU benchmark hygiene in the benchmark repository:**
   - admit a GPU run only after a sustained quiet period, not a single
     `load1` sample;
   - poll `nvidia-smi` at most every 5 s instead of every 0.25 s;
   - treat `-1` VRAM samples as "unknown", not as below the peak.
6. **Stop an orphaned GPU poller** if one is present. An
   `nvidia-smi ... -lms 500` left over from a finished task was found querying
   the GPU twice a second for 2.6 days.

## Optional Windows-side companion (proposal, not shipped)

A Windows scheduled task could catch a freeze that stops the whole WSL VM.
Every 10 s it would run `wsl.exe -e true` with a timeout and read GPU
dedicated memory through the `Win32_PerfFormattedData_GPUPerformanceCounters_*`
CIM classes. On failure it would append a line to a JSONL file under `%LOCALAPPDATA%`,
which Kookr would replay to the owning task on recovery.

On 2026-12-26 the guest stayed alive, so this companion would have added
nothing. It is left as a proposal until an incident shows the VM itself
stopping. It would also need the operator to install a scheduled task.
