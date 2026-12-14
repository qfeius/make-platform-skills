# Configure an automation

Use an automation when Make owns the trigger, condition and actions. For standard record events delivered to another system, see [Event subscriptions](event-subscriptions.md).

Check `makecli automation --help` or `makecli event --help` first. If the installed release lacks the requested command, explain the limitation; do not call internal APIs. Use the selected profile. Default to the beta app environment; pass `--appRole beta` explicitly if the installed help does not show beta as the default. Use `--appRole prod` on every command only when the user specifies production. Preserve the selected environment across reads, writes and retries, and name it when reporting results, including an empty list. Never fall back to production if beta is unavailable. Beta can send real messages and callbacks.

## Example: purchase order notification

1. Inspect the application's schema. Confirm the order object and the amount field, what counts as a qualifying order, and the recipient or HTTP destination. Do not invent field names or request secrets in chat.
2. Before writing or editing the definition, consult the [Automation DSL reference](../../makedsl/references/AutomationDSL.md) for trigger fields, condition scope, action inputs and outputs. It includes complete purchase order and scheduled reminder examples. If only the makecli Skill is installed, install `makedsl` from the same channel and in the same scope first. Use only nodes supported by the target environment.
3. For `validate`, `create` and `update`, choose exactly one input: `-f` for a JSON/YAML file, or `--data-json "$RULE_JSON"` if a script already holds the full rule as one JSON object. Inline input is not a patch or a list. Pass it as one argument, keep credentials out of it, and use `-f` if the installed subcommand help does not list `--data-json`. Validate and create the disabled rule:

~~~sh
makecli automation validate -f purchase-alert.yaml --action create --app purchasing
makecli automation create -f purchase-alert.yaml --app purchasing
makecli automation get purchase_alert --app purchasing
~~~

4. To change only one setting, start with the **full definition** returned by get, edit that setting, validate with `--action update`, then run `automation update purchase_alert -f purchase-alert.yaml` with the same app flags. Update replaces the definition, not just the supplied fields. Preserve status, steps and timezone. For an enabled automation, review changed paths and obtain consent before adding `--confirm`. Do not retry an uncertain write without first reading the original key.
5. Only when asked to start delivery, run `automation enable purchase_alert` with the same app flags. A valid definition is not proof of delivery. For an authorized real event, use `automation run list --key purchase_alert`, then `automation run get <run-id>`. Check readiness, final status and the selected steps. An HTTP success is not proof the recipient completed its business process. Use `automation disable purchase_alert` to stop future triggers; history remains readable.
