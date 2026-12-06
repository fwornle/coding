# Continuous Integration

Four GitHub Actions workflows guard this repository — what each proves, and what a red run
actually means.

=== "⚡ Quick (~3 min)"

    ## The four workflows

    | Workflow | Runs on | Proves |
    |----------|---------|--------|
    | **tests** | push to `main`, every PR | The whole suite passes — lint, jest and `node:test` |
    | **Egress Lint** | push to `main`, every PR | No new code dials a provider cloud directly |
    | **Deploy Documentation** | push to `main` | The published site matches `main` |
    | **Cross-platform** | every PR | The installer works on Linux, macOS and Windows |

    Only Cross-platform skips pushes to `main` — it is PR-and-dispatch only.

    ## What CI cannot see

    No runner has Docker, the agent CLIs, the private submodules, or a corporate proxy. A green
    run therefore proves the suite passes **without** those, which is a real guarantee but a
    narrower one than "everything works".

    ## Two runners, split by content

    A test file belongs to jest or to `node:test` depending on whether it imports `node:test` —
    by content, not by filename. That is why a file cannot be claimed by both or dropped by both.

    ## When something goes red

    Read which workflow failed first: they mean entirely different things. A red **tests** is a
    code problem; a red **Egress Lint** is a policy problem; a red **Deploy Documentation** means
    the site no longer matches `main`.

=== "📚 Full"

    --8<-- "_tiers/ci/README.deep.md:3"
