# SeatSync — Claude Code Project Notes

## Deployment / Git workflow

- The live site is deployed from the **`main`** branch. Pushing to a feature branch (e.g. `claude/...`) does NOT update the live site.
- After completing work on the feature branch, **always merge or push the changes to `main`** so the user can see them live. Do this without being asked — the user has repeated this preference multiple times.
- Standard flow for each change:
  1. Commit on the current feature branch.
  2. Push the feature branch (`git push -u origin <branch>`).
  3. Fast-forward `main` to the feature branch and push `main` too (`git checkout main && git merge --ff-only <branch> && git push origin main`).
  4. Return to the feature branch to continue working.
