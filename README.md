# Jira Lens

A [Herdr](https://herdr.dev) popup for reading Jira tickets without leaving the terminal. Press
Cmd+J and it lists the tickets for the terminal you're in: the key in its git branch, keys on its
screen and tickets you read there before. Pick one to see its status, fields, description, an
epic's issues, links and comments. It only reads from Jira (every request is a GET).

![Jira Lens](preview.png)

## Install

Ask your Herdr agent to install `github.com/reubenjds/herdr-jira-lens`, or copy `mods/jira-lens`
into `~/.config/herdr-app/mods/` and merge `keys.json` into yours.

## Set up

Create `~/.config/jira-lens/config.json`:

```json
{ "site": "https://your-team.atlassian.net", "email": "<your Jira email>" }
```

Then give it an [Atlassian API token](https://id.atlassian.com/manage-profile/security/api-tokens),
either in the Keychain or as an environment variable Herdr can see:

```sh
security add-generic-password -s jira-lens -a "<your Jira email>" -w <token>
# or
launchctl setenv JIRA_LENS_TOKEN <token>
```

Until it can reach Jira, the popup shows a card with these steps. [RECIPE.md](RECIPE.md) has the
full design and behaviour. Jira Cloud only.

## License

MIT. Icons are from [Lucide](https://lucide.dev) (ISC), see
[THIRD_PARTY.md](mods/jira-lens/THIRD_PARTY.md).
