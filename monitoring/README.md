# API monitoring

Only records projected by `src/lib/observability/events.ts` are eligible for central collection. Static event names and bounded numbers are the schema. The exporter must never attach Express requests, logger messages, exceptions, stdout, Docker logs or database audit rows. Add a projection and marker regression before adding a field. Privileged actions stay in `admin_audit_log` under its existing access and retention policy.
