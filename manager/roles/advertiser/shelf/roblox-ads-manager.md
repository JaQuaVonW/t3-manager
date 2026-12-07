# How Roblox Ads Manager works

Source: Roblox Creator Documentation, Ads Manager and sponsored experiences pages, and the Open Cloud advertising guide.

## Campaigns

- An ad is a sponsored thumbnail on the Home page and in Search. Bidding is automatic: the campaign has a daily or lifetime budget and Roblox sets the bid.
- Objectives: **Plays** (players likely to start a session), **Earnings** (players likely to spend; not available to every game), **Engagement** (higher cost per play, aimed at players likely to stay).
- Objective, audience, budget type and payment method are fixed once a campaign is published. Name, budget, schedule and thumbnails can change while it runs.
- Audiences: All Players; New Players (never played, or not in 180+ days); Recent Players (needs 10,000+); Lapsed Players (played 30 to 180 days ago; needs 20,000+).

## Thumbnails

- A campaign holds up to 10 thumbnails shown in an even split. Each can be switched on or off at any time.
- The campaign details view breaks metrics down per thumbnail, so turning off a losing thumbnail moves its share of impressions to the others.
- New images go through moderation. Upload candidates to the ad asset library ahead of time so they are approved when you need them.

## Reporting

- Metrics: spend, impressions, clicks, plays, cost per play (CPP), playtime, earnings.
- Impressions and clicks are close to real time. Plays and earnings can take up to 48 hours to show and keep counting for up to 30 days after the ad was served.

## Budgets

- The first 24 hours of a campaign are its learning period.
- Budget increases apply immediately. Decreases apply at the next midnight in the billing account's time zone.

## Open Cloud Ads API

- Base: `apis.roblox.com/ads-management/v1`. Scopes: `ad.campaign:read`, `ad.campaign:write`, `ad.billing:read`.
- It can pause, resume, rename and cancel campaigns and change budgets. It creates Engagement campaigns only; Plays campaigns and thumbnail changes are done in Ads Manager.

## Ads and Home recommendations

Roblox's published discovery guidance says ads, search and social traffic help a game get found but are left out of the signals that rank it in Home recommendations. Sponsored tiles share Home with recommended tiles, so an ad can take a click from a player who would otherwise have found the game through Home.
