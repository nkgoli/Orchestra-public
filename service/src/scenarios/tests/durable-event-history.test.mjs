// Runs event-codec, committed-feed, and durable replay contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/realtime/tests/committed-feed.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/channel-event-codec.checks.mjs";
import { verifyContract as verify2 } from "../../composition/sidecar/tests/channel-append.checks.mjs";
import { verifyContract as verify3 } from "../../domain/tests/channel.checks.mjs";
import { verifyContract as verify4 } from "../../infrastructure/cockpit/tests/sqlite-cockpit-projection-store.checks.mjs";
import { verifyContract as verify5 } from "../../infrastructure/crash/tests/crash-battery.checks.mjs";
import { verifyContract as verify6 } from "../../infrastructure/event-store/tests/concurrency.checks.mjs";
import { verifyContract as verify7 } from "../../infrastructure/event-store/tests/construction-contention.checks.mjs";
import { verifyContract as verify8 } from "../../infrastructure/event-store/tests/outbox-claim-plan.checks.mjs";
import { verifyContract as verify9 } from "../../infrastructure/event-store/tests/sqlite-event-store.checks.mjs";
import { verifyContract as verify10 } from "../../transport/tests/realtime-routes.checks.mjs";
import { verifyContract as verify11 } from "../../infrastructure/event-store/tests/project-history.checks.mjs";

test("FR-AUD-001/NFR-REL-001: durable event history and replay", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("committed-feed", () => runContractModule(() => verify0()));
  await t.test("channel-event-codec", () => runContractModule(() => verify1()));
  await t.test("channel-append", () => runContractModule(() => verify2()));
  await t.test("channel", () => runContractModule(() => verify3()));
  await t.test("sqlite-cockpit-projection-store", () => runContractModule(() => verify4()));
  await t.test("crash-battery", () => runContractModule(() => verify5()));
  await t.test("concurrency", () => runContractModule(() => verify6()));
  await t.test("construction-contention", () => runContractModule(() => verify7()));
  await t.test("outbox-claim-plan", () => runContractModule(() => verify8()));
  await t.test("sqlite-event-store", () => runContractModule(() => verify9()));
  await t.test("realtime-routes", () => runContractModule(() => verify10()));
  await t.test("project-history", () => runContractModule(() => verify11()));
});
