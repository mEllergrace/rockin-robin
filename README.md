# Rockin-Robin is not here any more

The right place is **[moonsoup/rockin-robin, branch `main`](https://github.com/moonsoup/rockin-robin/tree/main)**.

This repository was an old copy, last updated on 1 August 2026. It gets no more updates.

The right repository is private for now. If GitHub answers "not found", the link is still correct: you need access to see it.

## What went wrong

Rockin-Robin is a personal project, and this copy was published under the wrong account.

The computer it was written on is signed in to two GitHub accounts, one for work and one for personal projects. GitHub's command line
tool keeps one *active* account for the whole computer. Any session can switch it, and from then on every other project uses that
account too, without a warning. A personal project can end up under the work account that way, and a push to the right one can fail.

## What we changed so that it does not happen again

1. **Every session has its own GitHub settings folder**, with the right account set in it. Switching the account in one session no longer
   changes it for the others:

   ```bash
   # one folder per account, made once
   GH_CONFIG_DIR="$HOME/.config/gh-personal" gh auth switch --user <personal-account>
   GH_CONFIG_DIR="$HOME/.config/gh-work"     gh auth switch --user <work-account>

   # each session is started with the folder that fits its project
   export GH_CONFIG_DIR="$HOME/.config/gh-personal"
   ```

2. **Personal is the default Git identity.** Work repositories set theirs themselves, one by one. Before, it was the other way round, so a
   new personal project quietly got the work identity.
3. **Scripts that push name the account they use.** They do not rely on whichever one is active.
