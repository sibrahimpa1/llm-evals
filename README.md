# Plumbline

An evaluation workbench for an AI support assistant: compare prompt and model variants answer by answer, decide what ships, and turn production failures into eval cases.

[Open the demo](https://sibrahimpa1.github.io/llm-evals/). It runs in the browser on synthetic data.

![Overview: a score dial for each variant, wrong answers by day and what needs a decision](docs/screenshots/overview.png)

## What it does

- **Overview.** Each variant with its score and whether it can ship, wrong answers by day, and the decisions waiting for the person signed in.
- **Compare.** Two variants side by side, or every variant at once, five sample trials per question. Pick a question to see both answers with their differences marked, why one failed, and the source it should have used.
- **Gate.** Tells a regression from run-to-run noise, overall and for each topic. When the data can't settle it, the answer is "not enough evidence", with the number of questions that would.
- **Overrides.** An engineer asks, the AI lead approves, for 1 to 14 days. An override covers one result and stops counting when the limits, the blockers or their size change. A guardrail failure can't be overridden, and an attack that was never run counts as one.
- **Production.** Failures are grouped, dated against deploys and help-center edits, and drafted into an eval case. The case has to catch the failures it came from, and a second person adds it. A critical case holds the gate until it has been run.
- **Judge.** Compares the LLM judge with human labels, corrects its pass rates for its known errors, and queues the most useful answers to label next. The judge counts in the gate only when agreement is high enough.
- **Routing.** Finds the cheapest split of topics over variants that keeps a pass rate and a latency limit, and scores it on questions it was not chosen on. A saved route goes through the same gate.
- **What a wrong answer costs.** Set the price of a wrong answer and see which split is cheapest once wrong answers count, and the price at which that changes. The gate shows the same decision in money: what a cheaper model saves, what its extra wrong answers cost with the likely range, and where the two break even.

| Compare | Gate | Production |
|---|---|---|
| ![Two answers to one question side by side](docs/screenshots/compare.png) | ![Release gate with the likely range for each topic](docs/screenshots/gate.png) | ![A failure group with the edit that started it](docs/screenshots/production.png) |

![The cheapest split for every price of a wrong answer](docs/screenshots/cost.png)

## Run it

```bash
pip install -e ".[dev]"
python -m evalkit.page --out site/index.html     # the demo page, one file
pytest -q                                        # with Node installed, also checks Python against the browser code
docker compose up --build                        # the page on the live service, http://localhost:8013
```

From the command line, for example in a deploy pipeline:

```bash
python -m evalkit.workbench gate v3-small        # exit 0 ready, 1 blocked, 3 not enough evidence
python -m evalkit.workbench route --floor 0.97   # the cheapest split that keeps 97%
python -m evalkit.workbench worth v3-small --wrong-cost 4   # exit 0 when it saves money all in
```

The harness underneath runs offline on sample replies, or live when the keys in `.env.example` are set:

```bash
python -m evalkit.demo                                       # score two prompts on sample replies
python -m evalkit.runner replay:prompt_v1 claude openai      # compare, with a run log in SQLite
python -m evalkit.guardrails replay:prompt_v1                # prompt leaks, injection, personal data, over-refusal
python -m evalkit.judge                                      # judge against hand labels
python -m evalkit.gate replay:prompt_v1                      # against baselines/main.json, for pull requests
python -m evalkit.dashboard                                  # the same comparison as a report without JavaScript
```

## The service

`evalkit/api.py` (FastAPI, SQLite) serves the page and keeps its decisions. It also runs the gate on pull requests from GitHub, scores yesterday's production answers every morning, opens an alert that names the help-center edit behind a drop, and writes every action and refusal to a hash-chained audit log.

| Endpoint | Who |
|---|---|
| `GET /api/workspace`, `GET /api/workspace/decisions/{variant}` | everyone signed in |
| `POST /api/workspace/{action}` | by role, see `PERMISSIONS` in `evalkit/workspace.py` |
| `POST /api/webhooks/github`, `/deploy`, `/help-center` | the sender, signed with its own secret |
| `GET /api/health`, `/api/ready`, `POST /api/session` | anyone |

The remaining endpoints are listed at the top of `evalkit/api.py`.

Security and recovery, each covered in `tests/test_hardening.py` or `tests/test_page.py`:

- The service does not start without `PLUMBLINE_TOKENS`, unless `PLUMBLINE_DEMO=1` says it is a demo. A browser gets a signed, HttpOnly session cookie, and the cookie alone cannot write.
- A webhook without its secret is refused, and a replayed delivery changes nothing.
- Jobs hold a lease, so another worker takes over after a crash without counting a day twice.
- State changes are saved in one transaction with their audit entry and survive a restart.
- Model calls have a timeout, bounded retries and no redirects. Replies are escaped before the judge sees them.
- The page allows only its own scripts, by hash. Model output and customer text are never parsed as markup.

## Design choices

- **Repeat trials, not single runs.** A question that fails once in five is marked unstable instead of blocking a release. The gate uses a paired interval over questions (Agresti-Min), and Holm's correction across topics.
- **Code checks before a model judge.** Format, grounding and accuracy are plain code: free and the same on every run.
- **The rules exist twice, and a test holds them together.** Python decides on the server; `evalkit/web/engine.js` runs the same rules in the browser, so a limit can be dragged and seen at once. `tests/test_parity.py` compares the two.
- **No framework and no SDKs.** The harness uses the standard library only, and the page is one HTML file with its font (Geist, OFL) and icons (Lucide, ISC) inside.
- **The pull-request baseline lives in git.** Accepting worse quality is a diff that gets reviewed.

## Limits

- All data is synthetic, and `tools/make_workbench.py` rebuilds it byte for byte. The variants, prices and latencies are illustrative, not measurements of real models.
- The price of a wrong answer is your own estimate; the $4 and 40,000 answers a month in the demo are placeholders. Every wrong answer counts the same, whatever the topic. The splits are scored on the questions they were chosen on, so expect a little less in production.
- In the public demo, decisions stay in the open tab and are gone after a reload. The service keeps them.
- The workbench reads sample trials from `data/workbench`. The runner does not write there yet, so new live runs do not show up in Compare by themselves.
- GitHub, Slack and the conversation log have live clients, but only the mocks have been exercised.
- SQLite and one server process. Several servers would need Postgres.

## License

MIT
