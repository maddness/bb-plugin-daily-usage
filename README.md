# Daily Usage

Daily Usage adds an hourly activity calendar to the BB sidebar. It covers the last four weeks, including today, in Moscow time (UTC+3). The interface is in Russian.

## Reading the chart

Scroll down from today to see earlier dates. The hour scale stays at the top and the dates stay on the left. With an hour focused, use the arrow keys to move between cells or Page Down and Page Up to move a week at a time. The summary covers all 28 days.

Blue bands show simultaneous agent runs. The fourth band darkens as more agents join. Dots show your messages. Select an hour for its active duration, peak concurrency and message count. Daily Usage reads the available history of regular, archived and hidden BB threads, including nested turns when the provider records their boundaries. Pauses for provider input are excluded. The summary counts overlapping work once.

Each date shows the sum of all agents' work for that day, including overlapping runs. Saturday and Sunday have a tinted date cell. The percentage at the right of each date cell estimates how much of the signed-in Codex account's weekly quota BB sessions used that day. It uses saved local Codex quota samples and requires Python 3.11 or later on the BB server. Days without usable samples show a dash.

The visible page refreshes every 30 seconds and at midnight. The BB server computes the chart and caches numeric quota samples and read positions locally. The browser receives aggregate counts, durations, quota estimates and time intervals.

## Installation

Install **Daily Usage** from BB Community, or install the tagged Git release from the terminal.

```sh
bb plugin install git:https://github.com/maddness/bb-plugin-daily-usage.git@v0.2.0
```

Open Daily Usage from the sidebar. If an integration sends jobs as a user, enter its envelope names in the plugin's automation marker setting. Each name matches a standalone first line such as `[nightly-job:2026-03-19:batch-42]`. Matching messages are excluded from message counts. The work itself still appears on the timeline.

## Development

```sh
npm ci --include=dev
npm run typecheck
npm test
python3 -B -m unittest discover -s tests
bb plugin build
```

The marketplace screenshot uses demonstration data.
