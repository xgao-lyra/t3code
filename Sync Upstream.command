#!/bin/zsh -f
set -eu
cd "${0:A:h}"
if [[ $(git branch --show-current) != harbor || -n $(git status --porcelain) ]]; then
  echo 'First switch to harbor and save your changes. Nothing has been merged.'
  exit 1
fi
if [[ $(git remote get-url upstream) != https://github.com/pingdotgg/t3code.git ||
      $(git remote get-url --push origin) != https://github.com/xgao-lyra/t3code.git ]]; then
  echo 'Unexpected Git remotes. Check origin and upstream before syncing.'
  exit 1
fi
git fetch --no-tags upstream main
git fetch --no-tags origin main
git merge-base --is-ancestor origin/main upstream/main || {
  echo 'Your fork’s main has its own changes. Stopped without overwriting them.'
  exit 1
}
git push origin refs/remotes/upstream/main:refs/heads/main
if ! git worktree list --porcelain | grep -qx 'branch refs/heads/main'; then
  if git merge-base --is-ancestor main upstream/main; then
    git branch -f main upstream/main
    git branch --set-upstream-to=origin/main main
  fi
fi
if git merge-base --is-ancestor upstream/main HEAD; then
  echo 'Harbor Code already includes these upstream changes.'
else
  echo "Updates ready for review: $(git rev-list --count HEAD..upstream/main) upstream commits."
  echo 'Your running build and harbor branch are unchanged.'
  echo 'Ask Codex to review and merge upstream/main into harbor, recheck privacy, rebuild and push to the fork.'
fi
