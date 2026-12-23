# Operations

> **Audience:** whoever runs the system: deploys it, answers an alarm, restores data or grants
> access. Every section must work as a step by step procedure for someone who did not build
> the system. Name roles, not people. No secret values, account numbers or host names of
> servers in this file; point to where they are kept instead.

## Runbook

> Health checks, start and stop, routine tasks, known failure modes and their fixes.

## Deploy and Rollback

> How a change reaches production, who may deploy, the checks before and after, and the
> exact rollback steps for each deploy path.

## Alarms

> Each alarm: what it means, where it is sent, the first three things to check, and when to
> escalate.

| Alarm | Meaning | First steps | Escalation |
| ----- | ------- | ----------- | ---------- |
|       |         |             |            |

## Backup and Restore

> What is backed up, how often, how long it is kept, where, and the tested restore steps with
> the date of the last restore test.

## Access

> Who may reach what (by role), how access is granted and removed, and the break-glass path.
