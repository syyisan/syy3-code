# Webhook notifications

syy3code can tell you when an agent needs you by posting to a webhook you choose. Point it at a service such as IFTTT to get a push notification on your phone, a chat message, or anything else that service can do. It works without T3 Connect.

## Set it up

1. Open **Settings → syy3code → Notifications**. If you use more than one environment, pick one in the scope picker first. Each environment sends its own notifications with its own webhook.
2. Paste the webhook URL into **Notification webhook** and press Enter. The URL is stored as a secret: syy3code shows it masked from then on. To change it, paste a new one. To stop sending, remove it.
3. Choose **Send test** to check the URL works.

Only a connection that can manage access to the environment, such as the desktop app on the machine itself, can set or change the URL. Paired devices that can change settings can still choose which events to send.

The URL must be a public `https://` address. Addresses on your own network, `localhost`, and Tailscale addresses are refused when you save and again at each send.

## Choose what you hear about

**Notify me about** sets every event at once:

- **Important only** (the default): approvals, questions, failed turns, and messages from agents.
- **Everything**: also each finished turn.
- **Nothing**: keep the webhook but send nothing.

Then turn single events on or off below. A hand-picked mix shows as **Custom**.

Notifications from the same thread that arrive within a few seconds go out together as one post, led by the most urgent. An approval or question you answer before it is sent is dropped. When a subagent needs your approval, you hear about it under its main thread's name. A side chat's finished turns and questions don't send notifications.

## Ask an agent to notify you

Agents in the environment can send a notification themselves. Ask for it in plain words, such as "ping me when the deploy is done" or "let me know if the nightly run fails". Scheduled tasks can do the same. Agents send these only when you asked or when an unattended task finds something you need to act on. They don't use it for progress updates.

If **Messages from agents** is off, or no webhook is set, the agent is told so and doesn't retry. The same goes for an agent that sends too many in a short time.

## Use it with IFTTT

1. In IFTTT, create an applet whose trigger is **Webhooks → Receive a web request** and give the event a name, such as `syy3code`.
2. For the action, choose a notification and use `{{Value1}}` as the title and `{{Value2}}` as the message. `{{Value3}}` holds the thread title.
3. Copy your webhook URL from the Webhooks service settings, in the form `https://maker.ifttt.com/trigger/syy3code/with/key/<your key>`, and paste it into syy3code.

## What is sent

Each post is a JSON body with these fields:

| Field                        | Contents                                                                |
| ---------------------------- | ----------------------------------------------------------------------- |
| `value1`, `value2`, `value3` | Title, message, and thread title, for IFTTT.                            |
| `title`, `message`           | The same title and message.                                             |
| `level`                      | `info`, `warning`, or `error`.                                          |
| `event`                      | `approval`, `input`, `failure`, `completion`, `agent`, or `test`.       |
| `thread`, `threadId`         | The thread's title and id. Empty and `null` when no thread is involved. |
| `environment`                | The name of the environment that sent it.                               |
| `count`                      | How many notifications this post combines.                              |
| `occurredAt`                 | When it was posted, as an ISO 8601 time.                                |

Thread titles and agents' messages go to the service behind the URL, so choose one you trust.
