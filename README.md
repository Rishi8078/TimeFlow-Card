

![TimeFlow Card Preview](assets/thumbnail.png)

A beautiful, highly customizable time card for Home Assistant. Use it as a countdown to an upcoming date, a count-up timer since a past event, or a live view of Home Assistant, Alexa, Google Home and Voice Satellite timers. It includes multiple layouts, progress-circle options, a visual editor, and built-in Jinja2 template support.

[![Home Assistant][ha_badge]][ha_link] [![HACS][hacs_badge]][hacs_link] [![GitHub Release][release_badge]][release] [![Buy Me A Coffee][bmac_badge]][bmac] ![downloads]


## Table of contents

**[`Installation`](#installation)**  **[`Configuration`](#configuration)** **[`Listy`](#the-listy-style)** **[`Examples`](#examples)** **[`Styling`](#styling)** **[`Templates`](#-template-support)** **[`Featured In`](#-featured-in)**
<br>

## Installation

#### HACS (Recommended)

<div align="left">
  <a href="https://my.home-assistant.io/redirect/hacs_repository/?owner=rishi8078&repository=Timeflow-card" target="_blank" rel="noopener noreferrer">
    <img src="https://my.home-assistant.io/badges/hacs_repository.svg" alt="Open in HACS" width="200">
  </a>
</div>

####  Manual Installation

1.  Download `timeflow-card.js` from the latest [release](https://github.com/Rishi8078/TimeFlow-Card/releases).
2.  Copy the file to your `config/www/` directory.
3.  Add the card to your resources:
    ```yaml
    resources:
      - url: /local/timeflow-card.js
        type: module
    ```

## Configuration

This card offers a wide range of options to customize its appearance and behavior. `target_date` is the primary date field:

- In `mode: count_down`, `target_date` is the end date.
- In `mode: count_up`, `target_date` is the start or "since" date.

If `timer_entity` or smart-timer auto-discovery is used, timer data takes priority over date-based calculations.

| Option | Type | Default | Description |
| :-- | :-- | :-- | :-- |
| `style` | string | `classic` | Card layout: `classic`, `eventy`, `classic-compact`, `gridy`, `minimal-square`, or `listy`. |
| `mode` | string | `count_down` | Time mode: `count_down` or `count_up`. |
| `target_date` | string | `null` | Main date field. In count-down mode this is the target date. In count-up mode this is the start date. Supports ISO strings, entity IDs, and templates. |
| `creation_date` | string | `null` | Optional start date for count-down progress calculations. Supports ISO strings, entity IDs, and templates. |
| `count_up_goal_date` | string | `null` | Optional goal/end date for count-up progress. Supports ISO strings, entity IDs, and templates. |
| `count_up_cycle` | string / number | `null` | Optional repeating count-up cycle such as `30d`, `12h`, `24:00:00`, or raw seconds. Supports templates. |
| `timer_entity` | string | `null` | Home Assistant `timer`, `sensor`, or `input_datetime` entity. Overrides date-based display logic. |
| `auto_discover_alexa` | boolean | `false` | Automatically discover Alexa timer entities from the Alexa Media Player integration. |
| `auto_discover_google` | boolean | `false` | Automatically discover Google Home timer entities from the HA Google Home integration. |
| `auto_discover_voice_satellite` | boolean | `false` | Automatically discover timers held by Voice Satellite `assist_satellite` entities, and timers on Home Assistant `timer_list` entities such as Voice PE and other ESPHome satellites (Home Assistant 2026.12 or newer). |
| `auto_discover_timers` | boolean | `false` | Automatically discover Home Assistant's own native `timer.*` entities. |
| `timer_entities` | list | `[]` | Native timers to discover. Empty or unset discovers every `timer.*` entity. |
| `hide_when_inactive` | boolean | `false` | Remove the card from the view while there is nothing to count: before the start date, and once the target or goal date has passed. |
| `title` | string | auto | Card title. Falls back to an automatic title when omitted. Supports templates. |
| `subtitle` | string | `null` | Optional subtitle override. Supports templates. |
| `subtitle_prefix` | string | `null` | Text prepended to the generated subtitle, such as `in` or `Only`. |
| `subtitle_suffix` | string | `null` | Text appended to the generated subtitle, such as `left` or `elapsed`. |
| `header_icon` | string | `null` | Optional Material Design icon shown next to the title in all styles. |
| `header_icon_color` | string | `null` | Optional header icon color. Supports templates. |
| `header_icon_background` | string | `null` | Optional background color behind the header icon. Supports templates. |
| `show_years` | boolean | `false` | Show years in the elapsed or remaining time output. |
| `show_months` | boolean | `false` | Show months in the elapsed or remaining time output. |
| `show_weeks` | boolean | `false` | Show weeks in the elapsed or remaining time output. |
| `show_days` | boolean | `true` | Show days in the elapsed or remaining time output. |
| `show_hours` | boolean | `true` | Show hours in the elapsed or remaining time output. |
| `show_minutes` | boolean | `true` | Show minutes in the elapsed or remaining time output. |
| `show_seconds` | boolean | `true` | Show seconds in the elapsed or remaining time output. |
| `compact_format` | boolean | auto | Use compact unit formatting such as `2d 5h 30m`. When unset, compact formatting is auto-enabled when 3 or more units are shown. |
| `show_name_in_countdown` | boolean | `true` | Alexa and Google Home timers: `false` leaves the timer's name out of the countdown line. |
| `text_color` | string | theme | Primary text color. Supports templates. |
| `background_color` | string | theme | Card background color. Supports templates. |
| `progress_color` | string | theme | Progress-circle color. Supports templates. |
| `icon_size` | number | `100` | Base progress circle size in pixels. Auto-scales with the card dimensions. |
| `stroke_width` | number | `15` | Thickness of the progress circle stroke. |
| `progress_bg_stroke` | string | `#FFFFFF1A` | Background track color for the progress circle. |
| `progress_bg_opacity` | number | theme | Background track opacity percentage from `0` to `100`. |
| `invert_progress` | boolean | `false` | Start the progress circle full and subtract from it instead of filling it up. |
| `width` / `height` | string / number | `null` | Fixed card dimensions, for example `"200px"`, `"100%"`, or `180`. |
| `aspect_ratio` | string | `null` | Aspect ratio for responsive sizing, for example `"1/1"` or `"16/9"`. |
| `expired_text` | string | localized | Text shown when a countdown completes. Supports templates. |
| `expired_animation` | boolean | `true` | Enables the celebration animation when a countdown expires. |
| `snow` | boolean | `false` | Falling snow, with spinning snowflakes, that piles up along the bottom of the card and slowly melts. Never blocks a tap, pauses when the card is off screen, and stands still with reduced motion. |
| `tap_action` | object | auto | Tap action for the card. Timer entities default to `more-info` when no tap action is set. |
| `hold_action` | object | `null` | Hold action for the card. |
| `double_tap_action` | object | `null` | Double-tap action for the card. |
| `card_mod` | object | `null` | Advanced styling via [card-mod](https://github.com/thomasloven/lovelace-card-mod) integration. |


### The `listy` style

`style: listy` draws one row per timer instead of one card per timer: every Alexa,
Google Home, Voice Satellite and Home Assistant timer that is currently running,
plus any countdowns you pin by hand. Rows sort finished first, then running
soonest-first, then paused.

```yaml
type: custom:timeflow-card
style: listy
title: Smart Timers
auto_discover_alexa: true
auto_discover_google: true
auto_discover_voice_satellite: true
auto_discover_timers: true
timer_entities:          # optional: leave out to discover every timer.* entity
  - timer.tea
  - timer.laundry
expired_row_animation: shake
countdowns:
  - title: Trip To Poland
    target_date: '2026-11-01'
    header_icon: mdi:bag-suitcase
```

| Option | Type | Default | Description |
| :-- | :-- | :-- | :-- |
| `max_timers` | number | `5` | Discovered rows to draw before the list is truncated (`1`-`20`). Pinned countdowns are never truncated. |
| `countdowns` | list | `[]` | Countdowns pinned into the list. Each entry takes `target_date`, `creation_date`, `count_up_goal_date`, `count_up_cycle`, `mode`, `title`, `subtitle`, `expired_text`, `header_icon`, `header_icon_color`, `header_icon_background`, `background_color`, `text_color` and `progress_color`. |
| `countdowns_template` | string | `null` | Home Assistant Jinja template returning a JSON array of countdown entries. Valid generated entries are appended after `countdowns`. |
| `show_count` | boolean | `true` | Row-count badge in the header. |
| `expired_row_animation` | string | `none` | What a finished row does to get noticed: `swing` or `pulse` (icon only), `shake` or `hop` (whole row). Honours the system's reduced-motion setting. |
| `timer_entities` | list | `[]` | Native timers to discover. Empty or unset discovers every `timer.*` entity. |
| `countdown_style` | string | `default` | How each row is drawn: `default`, `pill` or `eventy`. See [Countdown styles](#countdown-styles). |
| `timer_controls` | boolean | `false` | Tap a `timer_list` timer row for +5 min, -5 min, Pause / Resume and Cancel. See [Timer controls](#timer-controls). |

#### Countdown styles

`countdown_style` (**Countdown Style** in the visual editor) sets how every row
in the list is drawn. Every style keeps the same row height, icon and text
sizes, so switching between them never changes the size of the card.

| `countdown_style` | Each row shows |
| :-- | :-- |
| `default` | Icon, title and status, and a progress ring on the right |
| `pill` | The time left in a pill (`04:12`), with the timer's name and device on the left. Pinned date countdowns keep their ring. |
| `eventy` | The big number and unit of the eventy style on the right (`14 MINS`, `95 DAYS`) |

```yaml
type: custom:timeflow-card
style: listy
title: Timers
auto_discover_voice_satellite: true
countdown_style: eventy
```

#### Timer controls

With `timer_controls: true` (**Timer Controls** in the editor), tapping a timer
row opens **+5 min**, **-5 min**, **Pause / Resume** and **Cancel** underneath
it; tap the row again to close them. The controls work with every countdown
style.

```yaml
type: custom:timeflow-card
style: listy
title: Timers
auto_discover_voice_satellite: true
countdown_style: pill
timer_controls: true
```

- Controls only work on timers from Home Assistant's `timer_list` entities
  (Home Assistant 2026.12 or newer), such as Voice PE and other ESPHome
  satellites. Alexa, Google Home, Voice Satellite, `timer.*` and pinned rows
  have no controls and keep the card's normal tap action.
- Each button only appears if the device supports it.
- **-5 min** is turned off with five minutes or less left, so it never ends a
  timer by accident.

#### Dynamic countdowns

`countdowns_template` is evaluated by Home Assistant's template renderer over its
existing WebSocket subscription, not by the card. Return a JSON array whose
entries use the same fields as `countdowns`; each entry needs a valid
`target_date` or `timer_entity`. `target_date` accepts the same ISO date/time,
entity, and template values as a manually configured entry. Generated entries behave
exactly like manual ones. For timed events, use `creation_date` for the
start and `target_date` for the finish.
Supported entry fields include `mode`, `title`, `subtitle`, `creation_date`,
`count_up_goal_date`, `count_up_cycle`, `expired_text`, `header_icon`,
`header_icon_color`, `header_icon_background`, `background_color`, `text_color`,
and `progress_color`.

Manually configured `countdowns` appear first, followed by the generated
entries; discovered timer rows remain in their existing position ahead of both.
Home Assistant tracks template entity dependencies and pushes updates when they
change, so no polling is added. The card filters invalid JSON and invalid array
members; empty, malformed, or non-array output becomes an empty generated list
and never removes manual entries or crashes the card. Rows are only repainted
when their displayed values change. The visual editor keeps the manual countdown
editor and adds a separate multiline **Dynamic Countdowns** field.

For example, if `sensor.upcoming_birthdays` has a `birthdays` attribute
containing objects with `name` and `date` fields, the attribute can be either a
native list or a JSON-encoded string:

```yaml
type: custom:timeflow-card
style: listy
title: Upcoming Birthdays
countdowns:
  - title: Anniversary
    target_date: "2026-11-01"
    header_icon: mdi:heart
countdowns_template: |
  {% set raw = state_attr('sensor.upcoming_birthdays', 'birthdays') or [] %}
  {% set birthdays = (raw | from_json(default=[])) if raw is string else raw %}
  [
  {% for birthday in birthdays %}
    {
      "title": {{ birthday.name | tojson }},
      "target_date": {{ birthday.date | tojson }},
      "header_icon": "mdi:cake-variant"
    }{% if not loop.last %},{% endif %}
  {% endfor %}
  ]
```

The `from_json(default=[])` branch handles a JSON-encoded attribute, while an
attribute already represented as a list is used directly. Adjust `name` and
`date` to match the keys in your sensor's birthday objects. `header_icon` is
supported for pinned countdown rows. Only valid countdown source fields are
accepted; this feature does not add new date formats or infer missing dates.

Each source styles its own rows. Replace `alexa` with `google`, `voice` or
`timer` for the other three:

| Option | Default | Description |
| :-- | :-- | :-- |
| `alexa_icon` | `mdi:amazon-alexa` | Row icon. |
| `alexa_color` | brand tint | Icon colour. |
| `alexa_background` | brand tint | Icon chip background. |
| `alexa_ring` | `progress_color` | Progress ring colour. |
| `alexa_text` | theme | Row title and subtitle colour. |
| `alexa_pill` | transparent | Row background, the pill itself. |

## Examples
![TimeFlow Card Showcase](assets/Showcase.png)

### 🏠 Count-Up Since Move-In

Track elapsed time since a past event using `mode: count_up`. This example uses the `classic-compact` layout, an optional header icon, an inverted progress ring, and a `count_up_goal_date` so the circle has a meaningful end point. If you prefer a repeating ring instead, replace `count_up_goal_date` with `count_up_cycle: 30d`.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
style: classic-compact
mode: count_up
title: Time Since Move-In
subtitle_suffix: lived here
target_date: "2025-06-01T10:30:00"
count_up_goal_date: "2026-06-01T10:30:00"
show_years: false
show_months: false
show_weeks: false
show_days: true
show_hours: true
show_minutes: true
show_seconds: false
header_icon: mdi:home-heart
header_icon_color: "#6E4B2F"
header_icon_background: "rgba(110, 75, 47, 0.12)"
background_color: "#FFF8F1"
text_color: "#4A3828"
progress_color: "#C77D4E"
progress_bg_stroke: "#E8D6C5"
progress_bg_opacity: 100
invert_progress: true
stroke_width: 10
```

</details>

-----

### 🗂️ Eventy Style 

The `eventy` layout is the most compact style and now works cleanly with or without a header icon. If no `header_icon` is provided, the title shifts over automatically and the layout stays aligned.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
style: eventy
title: Next Bin Collection
target_date: sensor.next_bin_collection
show_years: false
show_months: false
show_weeks: false
show_days: true
show_hours: false
show_minutes: false
show_seconds: false
background_color: "#F3F7F2"
text_color: "#243026"
progress_color: "#5E8C61"
expired_animation: false
```

</details>

-----

### 🗓️ Daily Agenda Countdown

![calendar](assets/calendar.png)

This is a smart "Daily agenda" card. It automatically updates to show you what's next on your calendar for the day and elegantly hides the countdown when there's nothing scheduled.

**Note:** Remember to replace `calendar.your_calendar_entity` with your own calendar entity ID.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
title: >-
  {% set event = state_attr('calendar.your_calendar_entity', 'start_time') %} {%
  if event and (now().date() == as_datetime(event).date()) %}
    {{ state_attr('calendar.your_calendar_entity', 'message') }}
  {% else %}
    No Events Today
  {% endif %}
target_date: >-
  {% set event = state_attr('calendar.your_calendar_entity', 'start_time') %} {%
  if event and (now().date() == as_datetime(event).date()) %}
    {{ event }}
  {% else %}
    2000-01-01T00:00:00  # A past date to prevent the countdown
  {% endif %}
creation_date: "{{ now().replace(hour=0, minute=0, second=0, microsecond=0).isoformat() }}"
show_months: false
show_days: true
show_hours: true
show_minutes: true
show_seconds: false
background_color: "#075056"
text_color: "#E4EEF0"
progress_color: "#FF5B04"
expired_animation: false
expired_text: Enjoy Your Day!
stroke_width: 10
card_mod:
  style: |
    ha-card .title {
      font-size: 2.2rem;
    }
    ha-card .subtitle {
      font-size: 1.0rem;
    }
```
</details>

-----

### ☀️ Daily Progress Tracker

![grid](assets/stroke.png)

Track the current day. The progress circle fills up as the day goes on, and the subtitle dynamically displays the percentage of the day that has passed.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
title: Today
subtitle: " {{ (now().hour / 24 * 100) | round() }}%"
target_date: >-
  {{ (now().replace(hour=23, minute=59,
  second=59)).strftime('%Y-%m-%dT%H:%M:%S') }}
creation_date: "{{ now().replace(hour=0, minute=0, second=0).strftime('%Y-%m-%dT%H:%M:%S') }}"
show_days: false
show_hours: true
show_minutes: true
show_seconds: true
aspect_ratio: 1/1
height: 180
icon_size: 60
text_color: "#424244"
background_color: "#FAFEFE"
progress_color: "#FB4E5B"
stroke_width: 6
card_mod:
  style:
    .: |
      ha-card .title {
        font-size: 1.2rem;
      }
      ha-card .subtitle {
        font-size: 2rem;
      }
    progress-circle$: |
      .progress-bg {
        stroke: #E5E6EA; /* Dark gray background track */
      }
```

</details>

-----

### 🎂 Dynamic Birthday Countdown

![grid](assets/birthday.png)


A fully automated birthday countdown. It calculates the person's upcoming age and even changes its color scheme based on the birth month. Simply fill in the name and birthdate in the designated `title`, `target_date`, and `text_color` sections to personalize it for anyone.

<details>
<summary>View YAML</summary>

**To customize for different people, you need to update the variables in three places:**

1.  **In the `title` section** - change these 4 variables:
    ```yaml
    {% set person_name = "John" %}
    {% set birth_year = 1989 %}
    {% set birthday_month = 10 %}
    {% set birthday_day = 31 %}
    ```
2.  **In the `target_date` section** - change these 2 variables:
    ```yaml
    {% set birthday_month = 10 %}
    {% set birthday_day = 31 %}
    ```
3.  **In the `text_color` section** - change these 2 variables:
    ```yaml
    {% set birthday_month = 10 %}
    {% set birthday_day = 31 %}
    ```
    


```yaml
type: custom:timeflow-card
title: >-
  {% set person_name = "John" %}
  {% set birth_year = 1989 %}
  {% set birthday_month = 10 %}
  {% set birthday_day = 31 %}
  {% set current_date = now() %}
  {% set this_year_birthday = current_date.replace(month=birthday_month, day=birthday_day, hour=0, minute=0, second=0, microsecond=0) %}
  {% if current_date > this_year_birthday %}
    {% set next_birthday = this_year_birthday.replace(year=this_year_birthday.year + 1) %}
  {% else %}
    {% set next_birthday = this_year_birthday %}
  {% endif %}
  {% set age = next_birthday.year - birth_year %}
  {{ person_name }}'s {{ age }}{{ 
    'st' if age % 10 == 1 and age % 100 != 11 else
    'nd' if age % 10 == 2 and age % 100 != 12 else
    'rd' if age % 10 == 3 and age % 100 != 13 else
    'th'
  }} Birthday

target_date: >-
  {% set birthday_month = 10 %}
  {% set birthday_day = 31 %}
  {% set current_date = now() %}
  {% set this_year_birthday = current_date.replace(month=birthday_month, day=birthday_day, hour=0, minute=0, second=0, microsecond=0) %}
  {% if current_date > this_year_birthday %}
    {% set next_birthday = this_year_birthday.replace(year=this_year_birthday.year + 1) %}
  {% else %}
    {% set next_birthday = this_year_birthday %}
  {% endif %}
  {{ next_birthday.isoformat() }}

creation_date: >-
  {% set current_date = now() %}
  {% set start_of_year = current_date.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0) %}
  {{ start_of_year.isoformat() }}

show_days: true
show_hours: true
show_minutes: true
show_seconds: false

text_color: >-
  {% set birthday_month = 10 %}
  {% set birthday_day = 31 %}
  {% set current_date = now() %}
  {% set this_year_birthday = current_date.replace(month=birthday_month, day=birthday_day, hour=0, minute=0, second=0, microsecond=0) %}
  {% if current_date > this_year_birthday %}
    {% set next_birthday = this_year_birthday.replace(year=this_year_birthday.year + 1) %}
  {% else %}
    {% set next_birthday = this_year_birthday %}
  {% endif %}
  {% set days_until = (next_birthday - current_date).days %}
  {% if days_until == 0 %}
    #FF6B6B
  {% elif days_until <= 7 %}
    #4ECDC4
  {% elif days_until <= 30 %}
    #45B7D1
  {% else %}
    #96CEB4
  {% endif %}

background_color: "#2C3150"
progress_color: "#D0CFCF"
aspect_ratio: 4/2
stroke_width: 6

card_mod:
  style: |
    ha-card .title {
      font-size: 2.2rem;
    }
    ha-card .subtitle {
      font-size: 2.0rem;
    }
```
</details>


-----

### 🌅 Automatic Sunrise & Sunset Card

![grid](/assets/gradient.png)

A fully automatic countdown to the next sunrise or sunset. It dynamically changes its title and target based on the time of day.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
title: "{{ ' Sunrise' if states('sun.sun') == 'below_horizon' else 'Next Sunset' }}"
target_date: >-
  {{ states('sensor.sun_next_rising') if states('sun.sun') == 'below_horizon'
  else states('sensor.sun_next_setting') }}
creation_date: |-
  {% if states('sun.sun') == 'below_horizon' %}
    {{ (states('sensor.sun_next_setting') | as_datetime).replace(day=(states('sensor.sun_next_setting') | as_datetime).day - 1).isoformat() }}
  {% else %}
    {{ (states('sensor.sun_next_rising') | as_datetime).replace(day=(states('sensor.sun_next_rising') | as_datetime).day - 1).isoformat() }}
  {% endif %}
show_days: false
show_hours: true
show_minutes: false
show_seconds: false
icon_size: 100
aspect_ratio: 16/9
progress_color: "#FFFFFA"
card_mod:
  style: |
    ha-card {
      background-image: linear-gradient(to top, #f43b47 0%, #453a94 100%)!important;
      border-radius: 32px !important;
      box-shadow:
        0 8px 24px rgba(161, 140, 209, 0.4),
        inset 0 1px 0 rgba(255, 255, 255, 0.1) !important;
      transition: transform 0.2s ease-in-out;
    }
    ha-card .title {
      font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-weight: 600;
      font-size: 3rem;
      color: #FFFFFF;

    }
    ha-card .subtitle {
      color: #D6B7E4; /* Soft complementary color */
      font-size: 1.5rem;
      font-weight: 400;
    }
```
</details>


-----

### 🛋️ Weekend Countdown

![grid](/assets/weekend.png)


Automatically counts down to your weekend. During the week, it shows the time remaining until Friday at 6 PM. Once the weekend begins, it switches to count down to the start of the work week on Monday morning.

<details>
<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
title: >-
  {% set wd = now().weekday() | int %} {{ 'Enjoy your weekend' if wd >= 5 else
  'Next Weekend Countdown' }}
target_date: |-
  {% set today = now().weekday() %}
  {% if today >= 5 %}
    {# Weekend - countdown to Monday 9 AM #}
    {% set days_until_monday = (7 - today) %}
    {{ (now() + timedelta(days=days_until_monday)).replace(hour=9, minute=0, second=0, microsecond=0).isoformat() }}
  {% else %}
    {# Weekday - countdown to next Friday 6 PM #}
    {% set days_until_friday = 4 - today %}
    {{ (now() + timedelta(days=days_until_friday)).replace(hour=18, minute=0, second=0, microsecond=0).isoformat() }}
  {% endif %}
creation_date: |-
  {% set today = now().weekday() %}
  {% if today >= 5 %}
    {# Weekend started Friday 6 PM #}
    {% set days_since_friday = today - 4 %}
    {{ (now() - timedelta(days=days_since_friday)).replace(hour=18, minute=0, second=0, microsecond=0).isoformat() }}
  {% else %}
    {# Weekday started Monday 9 AM #}
    {% set days_since_monday = today %}
    {{ (now() - timedelta(days=days_since_monday)).replace(hour=9, minute=0, second=0, microsecond=0).isoformat() }}
  {% endif %}
show_days: true
show_hours: true
show_minutes: false
show_seconds: false
text_color: "#E3943B"
background_color: "#2B362E"
progress_color: "#E3943B"
icon_size: 150
height: 280px
stroke_width: 10
card_mod:
  style: |
    ha-card .title {
      font-size: 2.2rem;
    }
    ha-card .subtitle {
      font-size: 1.0rem;
    }

```
</details>

-----

### 💾 Grid Layout with Multiple Timers

![grid](assets/grid.png)

Use a `grid` card to display multiple countdowns side-by-side. This example shows a long-term travel countdown next to a dynamic countdown for the next scheduled backup.

**Note:** Remember to replace the `sensor.backup_...` entities with your own backup sensors.

<details>
<summary>View YAML</summary>

```yaml
square: false
type: grid
cards:
  - type: custom:timeflow-card
    title: Going Home
    target_date: "2025-09-12T13:43:50"
    background_color: "#1F033A"
    text_color: "#E1C5FC"
    progress_color: "#9C3DF5"
    show_seconds: false
    show_minutes: false
    show_hours: false
    show_days: true
    show_months: false
    creation_date: "2025-07-12T13:43:50"
    height: 180
    icon_size: 80
    card_mod:
      style:
        .: |
          ha-card .title {
            font-size: 1.2rem;
          }
          ha-card .subtitle {
            font-size: 1rem;
          }
        progress-circle$: |
          .progress-bg {
            stroke: #E5E6EA; /* Dark gray background track */
          }
  - type: custom:timeflow-card
    title: Next backup
    target_date: sensor.backup_next_scheduled_automatic_backup
    background_color: "#313630"
    text_color: "#DFE2DF"
    progress_color: "#768273"
    show_seconds: false
    show_minutes: false
    show_hours: true
    show_days: false
    show_months: false
    creation_date: sensor.backup_last_successful_automatic_backup
    card_mod:
      style: |
        ha-card .title {
          font-size: 1.2rem;
        }
        ha-card .subtitle {
          font-size: 1.0rem;
        }
    aspect_ratio: 1/1
    height: 180
    icon_size: 80
columns: 2

```
</details>

----

## Styling 

For most setups, start with the built-in options such as `style`, `background_color`, `text_color`, `progress_color`, `progress_bg_stroke`, `progress_bg_opacity`, `header_icon`, and `invert_progress`. For full control over every element of the card, the [card-mod](https://github.com/thomasloven/lovelace-card-mod) integration is the recommended approach. It lets you write custom CSS to override the default styles of the card and its sub-components.

### Card Elements

This table includes the primary structural elements you can target with CSS selectors like `card-mod`.

| Element | Selector | Example Customizations |
| :--- | :--- | :--- |
| **Card** | `ha-card` | Change the `background`, `border-radius`, or add a `box-shadow`. |
| **Card Content** | `.card-content` | Adjust `padding`, `background`, or control the flexbox layout (`justify-content`). |
| **Header** | `.header` | Modify `margin-bottom` or change the alignment of items within the header. |
| **Title Section** | `.title-section` | Add a `border` around the title/subtitle area or change its `gap`. |
| **Title** | `.title` | Adjust `font-size`, `color`, `font-weight`, and `line-height`. |
| **Subtitle**| `.subtitle` | Modify `font-size`, `color`, `opacity`, and `font-style` (e.g., italic). |
| **Header Icon** | `.header-icon` | Change icon container `background`, `border-radius`, `padding`, or size variables. |
| **Content Area**| `.content` | Change the alignment (`align-items`, `justify-content`) of the progress circle area. |
| **Progress Section**| `.progress-section` | Adjust margins or positioning of the progress circle container. |
| **Progress Circle**| `.progress-circle` | Apply a `filter` like `drop-shadow` or adjust its `opacity`. |
| **Eventy Layout** | `.card-content-list` | Adjust the compact grid, padding, and spacing for the `eventy` style. |
| **Eventy Icon** | `.list-icon` | Customize the optional compact icon in the `eventy` style. |
| **Eventy Text** | `.list-title-section`, `.list-title`, `.list-subtitle` | Style the title and subtitle block for the `eventy` layout. |
| **Eventy Countdown** | `.list-countdown`, `.list-countdown-value`, `.list-countdown-unit` | Control the prominent value and unit shown on the right side of the `eventy` layout. |
| **Classic Compact Layout** | `.card-content-compact` | Adjust the grid, padding, and spacing for the `classic-compact` style. |
| **Classic Compact Icon** | `.compact-icon` | Customize the optional icon in the `classic-compact` style. |
| **Classic Compact Text** | `.compact-title-section`, `.compact-title`, `.compact-subtitle` | Style the title and subtitle block for the compact circle layout. |
| **Classic Compact Progress** | `.compact-progress` | Reposition or size the progress circle in the `classic-compact` layout. |


> [!IMPORTANT]  
> Please note that you might have to add `!important;` to some CSS styles that are already defined (see examples below).
#### Examples

> [!NOTE]
> Click on the headings below to expand the code and see the examples.

<details>

<summary>Changing the font size of Title & Subtitle</summary>

![font](assets/calendar.png)

<br>

```yaml
card_mod:
  style: |
    ha-card .title {
      font-size: 3rem;       
      font-weight: bold;
      line-height: 1.2;
    }
    ha-card .subtitle {
      font-size: 1.4rem;    
    }
```

</details>

<details>

<summary>Applying a gradient background with borders and shadows to a card </summary>

![gradient](assets/gradient.png)

<br>

```yaml
card_mod:
  style: |
    ha-card {
      background-image: linear-gradient(to top, #f43b47 0%, #453a94 100%)!important;
      border-radius: 32px !important;
      box-shadow:
        0 8px 24px rgba(161, 140, 209, 0.4),
        inset 0 1px 0 rgba(255, 255, 255, 0.1) !important;
      transition: transform 0.2s ease-in-out;
    }
```
</details>

<details>

<summary>Changing the layout to side by side to create a more compact card</summary>

![sts](assets/sts.png)
<br>

```yaml
card_mod:
  style: |
    .card-content {
      flex-direction: row !important;
      align-items: center !important;
      justify-content: space-between !important;
    }
    .header {
      margin-bottom: 0 !important;
    }
    .content {
      margin-top: 0 !important;
    }
```

</details>


<details>

<summary>Changing the progress track color with built-in options</summary>

![sts](assets/stroke.png)
<br>

```yaml
progress_bg_stroke: "#E5E6EA"
progress_bg_opacity: 100
```

</details>

<details>

<summary>Changing the background to an image</summary>

![sts](assets/exam.png)

**Note**: To use your own image, replace `/local/study.gif` in the code below with the path to your image or gif file. Your image should be located in your Home Assistant's `config/www` directory.

<br>

```yaml
card_mod:
  style: |
    ha-card {
      position: relative;
      overflow: hidden;
      background-color: transparent !important;
    }
    ha-card::before {
      content: "";
      position: absolute;
      top: 0; right: 0; bottom: 0; left: 0;
      background: url("/local/study.gif") center/cover no-repeat;
      /* adjust the blur radius to taste */
      filter: blur(0.2px);
      /* scale up slightly so edges don’t show when blurred */
      transform: scale(1.1);
      z-index: 1;
    }
    ha-card::after {
      content: "";
      position: absolute;
      top: 0; right: 0; bottom: 0; left: 0;
      background-color: rgba(0,0,0,0.35);
      z-index: 2;
    }
```

</details>
<details>

<summary>Classic iPod vibes</summary>

![ipod](assets/ipod.png)
<br>

```yaml
card_mod:
  style: |
    .title-section {
      background: rgba(0, 0, 0, 0.2);
      border-radius: 12px;
      padding: 40px;
      gap: 8px !important;
    }
```

</details>

## 📝 Template Support

Templates can be used in the following properties for dynamic content:

  - `title`
  - `subtitle`
  - `target_date`
  - `creation_date`
  - `count_up_goal_date`
  - `count_up_cycle`
  - `timer_entity`
  - `text_color`
  - `background_color`
  - `progress_color`
  - `expired_text`
  - `header_icon`
  - `header_icon_color`
  - `header_icon_background`

#### Example

![hvac](assets/hvac1.gif)

A card to track the life of your HVAC filter. It dynamically changes its progress and background colors to give you a quick visual cue as the replacement date gets closer.

**Note**: Remember to create an `input_datetime` helper in Home Assistant to store your last filter change date and replace `input_datetime.last_hvac_filter_change` in the code with your own entity ID.

<details>

<summary>View YAML</summary>

```yaml
type: custom:timeflow-card
title: HVAC Filter Countdown
creation_date: "{{ states('input_datetime.last_hvac_filter_change') }}"
target_date: >-
  {{ (as_datetime(states('input_datetime.last_hvac_filter_change')) +
  timedelta(days=90)).isoformat() }}
text_color: "#FFFFFF"
progress_color: >-
  {% set filter_timestamp =
  as_timestamp(states('input_datetime.last_hvac_filter_change')) %} {% set
  days_remaining = (filter_timestamp + 86400*90 - now().timestamp()) / 86400 %}
  {{ '#D32F2F' if days_remaining <= 3 else '#F57C00' if days_remaining <= 7 else
  '#1976D2' }}
background_color: >-
  {% set filter_timestamp =
  as_timestamp(states('input_datetime.last_hvac_filter_change')) %} {% set
  days_remaining = (filter_timestamp + 86400*90 - now().timestamp()) / 86400 %}
  {{ '#2C1810' if days_remaining <= 3 else '#2D1F0A' if days_remaining <= 7 else
  '#0D1A2E' }}
show_days: true
show_hours: false
show_minutes: false
show_seconds: false
stroke_width: 1
expired_text: 🔧 Filter Change Due!
card_mod:
  style: |
    ha-card .title {
      font-size: 1.3rem;
      font-weight: bold;
      text-shadow: 0 1px 2px rgba(0,0,0,0.5);
    }
    ha-card .subtitle {
      opacity: 0.85;
      font-weight: 500;
    }

```
</details>

---
## 📺 Featured In

Thanks to everyone who has covered TimeFlow Card on YouTube.

| Channel | Video |
|---|---|
| [ELV Elektronik](https://www.youtube.com/@elvelektronik) | [Home Assistant Weekly – Folge 46: Schnell Timer erstellen mit TimeFlow-Card](https://www.youtube.com/watch?v=-Bq_tvwlRa4) 🇩🇪 |
| [Alles Automatisch](https://www.youtube.com/@alles-automatisch) | [Timeflow Card – Dein Countdown für Silvester und Mehr!](https://www.youtube.com/shorts/d17-S4EouS4) 🇩🇪 |
| [Alles Automatisch](https://www.youtube.com/@alles-automatisch) | [Meine 5 liebsten Dashboard Cards für Home Assistant (HACS Edition)](https://www.youtube.com/watch?v=A5-7HkvDM8E) 🇩🇪 |
| [Steuer dein Leben](https://www.youtube.com/@SteuerdeinLeben) | [2 geniale Timer Karten für Home Assistant – auch mit Alexa nutzbar!](https://www.youtube.com/watch?v=DjA5e2sQDo8&t=260s) 🇩🇪 |
| [Mark Watt Tech](https://www.youtube.com/@MarkWattTech) | [5 Frontend HACS for Home Assistant (Custom Cards)](https://www.youtube.com/watch?v=wvNfXmEyGg4&t=127s) 🇬🇧 |
| [Byte of Geek](https://www.youtube.com/@Byteofgeek) | [I Found 5 Home Assistant Dashboard Cards You NEED to See in 2026](https://www.youtube.com/watch?v=Xc7X43DSfCM) 🇬🇧 |
| [CTech&Media](https://www.youtube.com/@CTechMedia) | [Das hat Home Assistant gefehlt: Smarte Timer & Countdowns](https://www.youtube.com/watch?v=a3NdUzjmHGY) 🇩🇪 |

Covered the card somewhere I've missed? [Open an issue](https://github.com/Rishi8078/TimeFlow-Card/issues) and I'll add it.

---
## 📄 License

MIT License - see the [LICENSE](https://www.google.com/search?q=LICENSE) file for details.

## ☕ Support Development

If you find this card useful, please consider supporting its development. Your contribution helps keep the project alive and growing.

<a href="https://coff.ee/rishi8078" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" style="height: 40px !important;width: 144.666px !important;" ></a>
-----

**TimeFlow Card - Made with ❤️ for the Home Assistant community**

<!-- Link references -->
[ha_badge]: https://img.shields.io/badge/Home%20Assistant-Compatible-green
[ha_link]: https://www.home-assistant.io/
[hacs_badge]: https://img.shields.io/badge/HACS-Compatible-orange
[hacs_link]: https://hacs.xyz/
[release_badge]: https://img.shields.io/github/v/release/Rishi8078/TimeFlow-Card
[release]: https://github.com/Rishi8078/TimeFlow-Card/releases
[bmac_badge]: https://img.shields.io/badge/buy_me_a-coffee-yellow
[bmac]: https://coff.ee/rishi8078
[Stars]:https://img.shields.io/github/stars/Rishi8078/TimeFlow-Card
[Last commit]:https://img.shields.io/github/last-commit/Rishi8078/TimeFlow-Card
[downloads]:https://img.shields.io/github/downloads/Rishi8078/TimeFlow-Card/total?style=flat-square
