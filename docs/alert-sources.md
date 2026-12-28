# Getting alerts in

The matcher needs one thing per credit: the amount, a bank reference (UTR or RRN), and a time. Everything else is plumbing. This page is the plumbing, honestly described.

| Source | Platforms | Latency | Effort | Main failure mode |
|---|---|---|---|---|
| Bank email forwarding | iOS, Android | seconds to minutes | low | lands in spam, or the mailbox goes quiet and nobody notices |
| Android notification listener | Android | seconds | medium, needs a sideloaded or self-built app | permission revoked by the OS or the vendor |
| SMS parsing | Android | seconds | medium | Play Store restricts SMS permissions; formats change per bank |
| iOS Shortcuts | iOS | n/a | n/a | Shortcuts cannot read another app's notifications or SMS |
| Manual entry | any | human speed | none | the owner forgets |

## Bank email forwarding

The most portable option, and the one that works on an iPhone.

1. In the bank's net-banking or card settings, turn on email alerts for credits.
2. In the mailbox that receives them, add a filter: sender is the bank, subject contains the credit wording, forward to an address your service reads.
3. Your adapter polls or receives that mailbox, parses amount, UTR and time, and calls `ingestAlert`.

Watch for: alerts that also fire on debits (parse the direction, not just the amount), the balance figure sitting next to the amount (take the transaction amount, not the available balance), and mail that arrives hours late after a bank outage.

## Android notification listener

A small app with notification access reads the bank app's notification and posts it to your endpoint. Fast and reliable while it works.

Watch for: the OS killing the service on battery saver, the user revoking access, and Play Store policy on notification access. If you distribute it, sideloading or an internal build is more realistic than a store listing.

## SMS parsing

Works, but only on Android, and Play Store policy restricts the SMS permission to apps whose core function is SMS. For a vendor-facing app this usually means a sideloaded build or an SMS-forwarding app the owner installs.

Watch for: every bank words its SMS differently, "Rs.250.00" vs "INR 250", amounts split across lines, and promotional SMS that mention an amount without being a credit. Keep the raw text with every parsed alert.

## iOS

There is no supported way for an app to read another app's notifications or SMS. Email forwarding is the practical route. Do not promise an iPhone user a notification-based setup.

## Manual entry

The fallback that always works: the owner opens the bank app and taps confirm. Keep it in the product even after automation is running, and make it the path for every item in the review queue.

## Parsing rules that save you later

- **Direction first.** A credit and a debit can carry the same amount. Reject debits before you look at the number.
- **Transaction amount, not balance.** Bank messages often contain both. The balance is the bigger number and it is the wrong one.
- **Keep the raw text.** Store the message body with the alert. When a parse goes wrong, the raw text is the only thing you can re-run.
- **Normalise the UTR, do not invent it.** Some banks call it UTR, some RRN, some "reference". Trim it, keep it as a string, and never build one from a pattern.
- **Assume duplicates.** The same credit can arrive twice, once by SMS and once by email. The UTR index in `ingestAlert` is what makes that harmless.
- **Add a heartbeat.** If no alert has arrived in a day, that is a bug in the source, not a quiet day. Alert the owner.
