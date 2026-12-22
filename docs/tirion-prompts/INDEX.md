# Tirion prompts

Every file here is a prompt given to Tirion (`tirion --build-base-model claude-sonnet-5-5 --prompt - ...`) to write or change code in this repository. The author wrote the prompts, read the diffs and ran the tests; Tirion wrote the code in `src/`, `tests/` and `scripts/`. Config files (`config/*.json`, `.sonarcloud.properties`) were edited by hand.

Only the prompts of the later part of the build were kept (p26 onward), and a few have no recorded session line (the output was not saved). Failed attempts are listed too. "Result" is the last summary line Tirion printed for that session; a failed result can be only the completion check or a provider error, and several of those prompts were run again.

| Prompt | Tirion session | Result |
|---|---|---|
| [p26e.md](p26e.md) | `sess_30b10fd3f3acad62` | no summary line |
| [p26f.md](p26f.md) | `sess_47d73a469d203c38` | completed in 23s |
| [p27a.md](p27a.md) | `sess_0cb837882e03bf2b` | completed in 30s |
| [p27b.md](p27b.md) | `sess_fac58d955cb65c6a` | completed in 28s |
| [p27c.md](p27c.md) | `sess_86896dab1fc479be` | completed in 22s |
| [p27d.md](p27d.md) | `sess_8c11ba2ae9466cf5` | no summary line |
| [p27e.md](p27e.md) | `sess_1cb849ed60dc350d` | failed after 42s |
| [p27f.md](p27f.md) | `sess_ed94619e45d4b33e` | no summary line |
| [p27g.md](p27g.md) | `sess_a6858b2e6dc6528e` | completed in 14s |
| [p28a.md](p28a.md) | `sess_972adb3f58d683a0` | completed in 1m 56s |
| [p28b.md](p28b.md) | `sess_fbe625859568a0ae` | completed in 29s |
| [p28c.md](p28c.md) | `sess_5d561853e73ff4a3` | completed in 21s |
| [p29a.md](p29a.md) | `sess_fa475ff6dd2bd407` | completed in 35s |
| [p30-report-fixes.md](p30-report-fixes.md) | `sess_aa1fbb53cbd2f052` | no summary line |
| [p31-nudge.md](p31-nudge.md) | `sess_1affc0d112a2f801` | completed in 32s |
| [p32-issue-workflow.md](p32-issue-workflow.md) | `sess_33425cbb4ad77286` | completed in 4m 34s |
| [p33-merge-proof.md](p33-merge-proof.md) | `sess_0f6ac466573ff7da` | completed in 4m 59s |
| [p33b.md](p33b.md) | `sess_99f23ba97262cb1f` | completed in 59s |
| [p34-shepherd.md](p34-shepherd.md) | `sess_00ef5b73859b7b0c` | completed in 5m 41s |
| [p35-plug-test.md](p35-plug-test.md) | `sess_b10c6f7682e5c337` | completed in 7m 20s |
| [p35b.md](p35b.md) | `sess_8586b57c0e6de557` | completed in 1m 32s |
| [p36-revert.md](p36-revert.md) | `sess_d93eff0fef352ad1` | failed after 6m 04s |
| [p37-typecheck-report.md](p37-typecheck-report.md) | `sess_0f78e150b60a0736` | completed in 8m 10s |
| [p38-verify-drill.md](p38-verify-drill.md) | `sess_44b436ee61fb2b87` | completed in 5m 04s |
| [p39-readme.md](p39-readme.md) | `sess_a67ebc987ac93c1a` | failed after 25s |
| [p39-readme.md](p39-readme.md) | `sess_e4ce4850f041f5e6` | failed after 16s |
| [p39b-readme.md](p39b-readme.md) | `sess_882ab30408bb2910` | failed after 32s |
| [p39b-readme.md](p39b-readme.md) | `sess_e9030910fe60f42d` | failed after 48s |
| [p39b-readme.md](p39b-readme.md) | `sess_be24292e8a63aaac` | completed in 2m 49s |
| [p40-verify-fixes.md](p40-verify-fixes.md) | `sess_1cf39b32f22177e7` | completed in 29s |
