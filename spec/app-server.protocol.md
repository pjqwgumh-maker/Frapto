# Frapto app-server protocol (v1)

The contract of `frapto app-server`: newline-delimited JSON-RPC 2.0 over stdio, between a client (Frapto Desktop,
`@frapto/app-server-client`) and the server. This file is the human-readable half; the machine-readable half is
`spec/app-server.schema.json`, generated from `packages/app-server-protocol` (`pnpm gen:appserver`).

> Skeleton. The sections below are filled in by the tasks that build what they describe (framing: Task 9,
> methods and notifications: Task 11, behaviour: Tasks 12-14, the rest: Task 17).

## Framing

## JSON-RPC subset

## Limits

## Versioning and `initialize`

## Methods

## Notifications

## Approvals

## Errors

## Security and secret hygiene

## Compatibility
