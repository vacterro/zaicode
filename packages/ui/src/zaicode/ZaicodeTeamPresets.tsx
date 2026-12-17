import { useState } from "react";
import { Users } from "lucide-react";
import type { ZaicodeAgentCreateInput, ZaicodeAgentDefinition, ZaicodeAgentTemplate } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export interface ZaicodeTeamMember {
  templateId: string;
  name: string;
}

export interface ZaicodeTeamPreset {
  id: string;
  name: string;
  nameId: string;
  members: readonly ZaicodeTeamMember[];
}

export const ZAICODE_TEAM_PRESETS: readonly ZaicodeTeamPreset[] = [
  {
    id: "solo",
    name: "Solo",
    nameId: "zaicode.teamPreset.solo.name",
    members: [{ templateId: "zaicode-template:implementer", name: "Implementer" }],
  },
  {
    id: "builder-reviewer",
    name: "Builder + Reviewer",
    nameId: "zaicode.teamPreset.builder-reviewer.name",
    members: [
      { templateId: "zaicode-template:saipen-operator", name: "Builder" },
      { templateId: "zaicode-template:auditor", name: "Reviewer" },
    ],
  },
  {
    id: "crew",
    name: "SAIPEN crew",
    nameId: "zaicode.teamPreset.crew.name",
    members: [
      { templateId: "zaicode-template:coordinator", name: "Coordinator" },
      { templateId: "zaicode-template:saipen-operator", name: "Builder" },
      { templateId: "zaicode-template:tester", name: "Tester" },
      { templateId: "zaicode-template:auditor", name: "Auditor" },
    ],
  },
  {
    id: "research-build",
    name: "Research → Build",
    nameId: "zaicode.teamPreset.research-build.name",
    members: [
      { templateId: "zaicode-template:researcher", name: "Researcher" },
      { templateId: "zaicode-template:implementer", name: "Implementer" },
    ],
  },
];

/** The create input for one member, or null when its template is unknown. */
export function zaicodeTeamMemberInput(
  member: ZaicodeTeamMember,
  templates: readonly ZaicodeAgentTemplate[],
): ZaicodeAgentCreateInput | null {
  const template = templates.find((item) => item.id === member.templateId);
  if (!template) return null;
  return {
    name: member.name,
    role: template.role,
    instructions: template.instructions,
    toolPolicy: { ...template.toolPolicy },
    templateId: template.id,
  };
}

export function ZaicodeTeamPresetsStrip({
  agents,
  templates,
  busy,
  onCreate,
  onClose,
}: {
  agents: readonly ZaicodeAgentDefinition[];
  templates: readonly ZaicodeAgentTemplate[];
  busy: boolean;
  onCreate: (inputs: ZaicodeAgentCreateInput[]) => Promise<void>;
  onClose: () => void;
}) {
  const { intl } = useZCodeIntl();
  const fmt = (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values);
  const [result, setResult] = useState<string | null>(null);
  const names = new Set(agents.map((agent) => agent.name.trim().toLowerCase()));

  const apply = async (preset: ZaicodeTeamPreset) => {
    const inputs: ZaicodeAgentCreateInput[] = [];
    let present = 0;
    for (const member of preset.members) {
      if (names.has(member.name.toLowerCase())) {
        present += 1;
        continue;
      }
      const input = zaicodeTeamMemberInput(member, templates);
      if (input) inputs.push(input);
    }
    await onCreate(inputs);
    setResult(
      fmt("zaicode.teamPreset.addedResult", {
        name: fmt(preset.nameId),
        count: inputs.length,
        present: present > 0 ? fmt("zaicode.teamPreset.alreadyThereSuffix", { count: present }) : "",
        pools: "",
      }),
    );
  };

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-border bg-card px-3 py-2 text-ui-xs" data-zaicode-team-presets>
      <div className="flex items-center gap-2">
        <Users className="size-3.5 text-foreground-subtle" />
        <span className="font-medium text-foreground">{fmt("zaicode.teamPreset.readyTitle")}</span>
        <span className="text-foreground-subtle">{fmt("zaicode.teamPreset.readyHint")}</span>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" onClick={onClose}>
          {fmt("zaicode.teamPreset.hideWord")}
        </Button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(210px,1fr))] gap-1.5">
        {ZAICODE_TEAM_PRESETS.map((preset) => {
          const allThere = preset.members.every((member) => names.has(member.name.toLowerCase()));
          return (
            <div key={preset.id} className="flex flex-col gap-1 border border-border bg-background p-2" data-zaicode-team-preset={preset.id}>
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-foreground">{fmt(preset.nameId)}</span>
                <Button size="sm" variant="outline" disabled={busy || allThere} onClick={() => void apply(preset)}>
                  {allThere ? fmt("zaicode.teamPreset.addedWord") : fmt("zaicode.teamPreset.addTeamWord")}
                </Button>
              </div>
              <span className="text-foreground-subtlest">
                {preset.members.map((member) => member.name).join(" · ")}
              </span>
            </div>
          );
        })}
      </div>
      {result ? (
        <span className="text-foreground" role="status">
          {result}
        </span>
      ) : null}
    </div>
  );
}
