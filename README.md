# What does this script do?

This script will go through every .git repository under a specified directory recursively and it will take all of the commits for the specified author in the specified time frame. For each commit it will create a separate anonymized empty commit (`Private contribution`) in the specified git repository with the date of the actual commit (normalized to `12:00:00 UTC` by default), without copying commit messages or work metadata. Re-runs are idempotent and skip already-imported commits.

# Why?

Most of the developers work in companies where their projects are usually scattered all over the place like Github, Gitlab, Bitbucket & other git servers. So, the idea of this script is to take all of the contributions for the specified author in a specific time frame and add those commits to a dummy repository on Github. That way all of the contributions will be added to the Github graph.

# Usage

```shell
yarn start <gitReposDirPath> <startDate> <endDate> <author> <outRepo> [options]
```

## Options

- `--dry-run` — preview matching/new commits without modifying `outRepo`
- `--name <name>` / `--email <email>` — override the Git identity used in `outRepo` (defaults to `outRepo`'s `git config user.name` / `user.email`)
- `--salt-file <path>` (or `CONTRIB_SALT` env var) — attach an opaque `Id: <hmac>` trailer per commit for exact cross-machine deduplication across separate clones
- `--exclude-remote <pattern>` — skip repos whose remote URL matches `<pattern>` (repeatable, e.g. `github.com`)
- `--preserve-time` — keep exact commit timestamps and timezones instead of normalizing to `12:00:00 UTC`
- `--include-merges` — include merge commits (excluded by default)

# Example

```shell
yarn start ~/git-repos 2022-01-01 2022-12-31 "John Doe" ~/dummy-outRepo
```

Preview and mirror non-GitHub repos with cross-machine HMAC deduplication:

```shell
yarn start ~/git-repos 2022-01-01 2022-12-31 "john@work.example" ~/dummy-outRepo \
  --exclude-remote github.com \
  --salt-file ~/.config/private-contributions-salt \
  --dry-run
```

# Tests

```shell
yarn test
```
