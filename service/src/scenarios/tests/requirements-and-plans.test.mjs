// Runs requirement-set, plan-version, acceptance, materialization, shared-plan, project-diagram, project-design and rendered-design contracts.
import test from "node:test";
import { runContractModule } from "../../../../testkit/scenarios/contract-case.mjs";
import { verifyContract as verify0 } from "../../application/tests/manager-accepted-plan-command-service.checks.mjs";
import { verifyContract as verify1 } from "../../application/tests/manager-plan-command-service.checks.mjs";
import { verifyContract as verify2 } from "../../application/tests/manager-requirement-command-service.checks.mjs";
import { verifyContract as verify3 } from "../../application/tests/plan-version-service.checks.mjs";
import { verifyContract as verify4 } from "../../application/tests/requirement-set-service.checks.mjs";
import { verifyContract as verify5 } from "../../domain/tests/requirement-set.checks.mjs";
import { verifyContract as verify6 } from "../../transport/tests/plan-review-routes.checks.mjs";
import { verifyContract as verify7 } from "../../transport/tests/requirement-review-routes.checks.mjs";
import { verifyContract as verify8 } from "../../domain/tests/project-plan.checks.mjs";
import { verifyContract as verify9 } from "../../application/tests/project-plan-service.checks.mjs";
import { verifyContract as verify10 } from "../../application/tests/manager-plan-tools.checks.mjs";
import { verifyContract as verify11 } from "../../transport/tests/project-plan-routes.checks.mjs";
import { verifyContract as verify12 } from "../../composition/sidecar/tests/project-plan-decisions.checks.mjs";
import { verifyContract as verify13 } from "../../composition/sidecar/tests/project-plan-traces.checks.mjs";
import { verifyContract as verify14 } from "../../domain/tests/project-diagram.checks.mjs";
import { verifyContract as verify15 } from "../../application/tests/project-diagram-service.checks.mjs";
import { verifyContract as verify16 } from "../../application/tests/manager-diagram-tools.checks.mjs";
import { verifyContract as verify17 } from "../../transport/tests/project-diagram-routes.checks.mjs";
import { verifyContract as verify18 } from "../../composition/sidecar/tests/project-diagrams.checks.mjs";
import { verifyContract as verify19 } from "../../application/tests/project-artifact-catalog.checks.mjs";
import { verifyContract as verify20 } from "../../composition/sidecar/tests/project-artifacts.checks.mjs";
import { verifyContract as verify21 } from "../../composition/sidecar/tests/human-wait-defaults.checks.mjs";
import { verifyContract as verify22 } from "../../composition/sidecar/tests/phase-spend.checks.mjs";
import { verifyContract as verify23 } from "../../domain/tests/project-design.checks.mjs";
import { verifyContract as verify24 } from "../../application/tests/project-design-service.checks.mjs";
import { verifyContract as verify25 } from "../../transport/tests/project-design-routes.checks.mjs";
import { verifyContract as verify26 } from "../../application/tests/manager-design-tools.checks.mjs";
import { verifyContract as verify27 } from "../../composition/sidecar/tests/project-designs.checks.mjs";
import { verifyContract as verify28 } from "../../application/tests/project-design-images.checks.mjs";
import { verifyContract as verify29 } from "../../infrastructure/design-render/tests/design-render.checks.mjs";
import { verifyContract as verify30 } from "../../domain/tests/project-design-html.checks.mjs";
import { verifyContract as verify31 } from "../../application/tests/work-flow-projection.checks.mjs";
import { verifyContract as verify32 } from "../../domain/tests/project-design-themes.checks.mjs";
import { verifyContract as verify33 } from "../../domain/tests/project-design-templates.checks.mjs";
import { verifyContract as verify34 } from "../../domain/tests/project-design-edits.checks.mjs";
import { verifyContract as verify35 } from "../../domain/tests/project-design-pictures.checks.mjs";
import { verifyContract as verify36 } from "../../domain/tests/project-design-contrast.checks.mjs";

test("REQ-101/104/105/106, PM-135, UI-171/172/173/175: immutable requirements, accepted plans, the shared project plan, its defaults after the human's wait, the project's flow, project diagrams, project designs and the artifact catalog", async (t) => {
  // Each checks module is its own subtest so one failure never hides the rest.
  await t.test("manager-accepted-plan-command-service", () => runContractModule(() => verify0()));
  await t.test("manager-plan-command-service", () => runContractModule(() => verify1()));
  await t.test("manager-requirement-command-service", () => runContractModule(() => verify2()));
  await t.test("plan-version-service", () => runContractModule(() => verify3()));
  await t.test("requirement-set-service", () => runContractModule(() => verify4()));
  await t.test("requirement-set", () => runContractModule(() => verify5()));
  await t.test("plan-review-routes", () => runContractModule(() => verify6()));
  await t.test("requirement-review-routes", () => runContractModule(() => verify7()));
  await t.test("project-plan", () => runContractModule(() => verify8()));
  await t.test("project-plan-service", () => runContractModule(() => verify9()));
  await t.test("manager-plan-tools", () => runContractModule(() => verify10()));
  await t.test("project-plan-routes", () => runContractModule(() => verify11()));
  await t.test("project-plan-decisions", () => runContractModule(() => verify12()));
  await t.test("project-plan-traces", () => runContractModule(() => verify13()));
  // ADR-315: the diagrams drawn beside the plan in Plan mode.
  await t.test("project-diagram", () => runContractModule(() => verify14()));
  await t.test("project-diagram-service", () => runContractModule(() => verify15()));
  await t.test("manager-diagram-tools", () => runContractModule(() => verify16()));
  await t.test("project-diagram-routes", () => runContractModule(() => verify17()));
  await t.test("project-diagrams", () => runContractModule(() => verify18()));
  // ADR-316: the artifact catalog over the project's stores, and read in a real Agent turn.
  await t.test("project-artifact-catalog", () => runContractModule(() => verify19()));
  await t.test("project-artifacts", () => runContractModule(() => verify20()));
  await t.test("human-wait-defaults", () => runContractModule(() => verify21()));
  // ADR-352: what a phase spent and the forecast for the next, on its review and in the Usage dashboard.
  await t.test("phase-spend", () => runContractModule(() => verify22()));
  // ADR-360: the designs the Agent makes and the human edits in Design mode.
  await t.test("project-design", () => runContractModule(() => verify23()));
  await t.test("project-design-service", () => runContractModule(() => verify24()));
  await t.test("project-design-routes", () => runContractModule(() => verify25()));
  await t.test("manager-design-tools", () => runContractModule(() => verify26()));
  await t.test("project-designs", () => runContractModule(() => verify27()));
  // ADR-366: design screens drawn with the packaged Chromium, and design links for agents' own browsers.
  await t.test("project-design-images", () => runContractModule(() => verify28()));
  await t.test("design-render", () => runContractModule(() => verify29()));
  // ADR-404: designs written in HTML and CSS, checked by a strict scanner and served without scripts.
  await t.test("project-design-html", () => runContractModule(() => verify30()));
  // ADR-405: the project's one flow, Mind map › Design › Plan › Code, and the default answer the Agent goes on from.
  await t.test("work-flow-projection", () => runContractModule(() => verify31()));
  // ADR-484: the design theme catalog the Agent suggests from and the human picks from.
  await t.test("project-design-themes", () => runContractModule(() => verify32()));
  // ADR-485: the design templates a new design starts from.
  await t.test("project-design-templates", () => runContractModule(() => verify33()));
  // ADR-487: exact text edits to a design screen and its stylesheet; ADR-488: picture slots that take generated pictures.
  await t.test("project-design-edits", () => runContractModule(() => verify34()));
  await t.test("project-design-pictures", () => runContractModule(() => verify35()));
  await t.test("project-design-contrast", () => runContractModule(() => verify36()));
});
