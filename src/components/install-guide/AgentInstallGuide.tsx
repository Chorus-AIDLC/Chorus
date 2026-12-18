"use client";

import { useTranslations } from "next-intl";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Collapsible,
  CollapsibleTrigger,
  CollapsibleContent,
} from "@/components/ui/collapsible";
import { ChevronDown } from "lucide-react";
import { CodeBlock } from "./CodeBlock";

interface AgentInstallGuideProps {
  apiKey: string | null;
}

export function AgentInstallGuide({ apiKey }: AgentInstallGuideProps) {
  const t = useTranslations("onboarding");
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const displayKey = apiKey || "<YOUR_API_KEY>";

  const profileStep = (
    <div>
      <h3 className="mb-2 text-sm font-medium text-foreground">
        {t("install.profileStep.title")}
      </h3>
      <CodeBlock language="bash" code={`export CHORUS_AGENT_PROFILE="<agent-uuid>"`} />
      <p className="mt-2 text-xs text-muted-foreground">
        {t("install.profileStep.desc")}
      </p>
    </div>
  );

  return (
    <Card className="w-full">
      <CardContent className="p-6">
        <Tabs defaultValue="claude-code" className="w-full">
          <TabsList className="w-full justify-start overflow-x-auto">
            <TabsTrigger value="claude-code" className="shrink-0">
              {t("install.tabs.claudeCode")}
            </TabsTrigger>
            <TabsTrigger value="codex" className="shrink-0">
              {t("install.tabs.codex")}
            </TabsTrigger>
            <TabsTrigger value="trae" className="shrink-0">
              {t("install.tabs.trae")}
            </TabsTrigger>
            <TabsTrigger value="kiro" className="shrink-0">
              {t("install.tabs.kiro")}
            </TabsTrigger>
            <TabsTrigger value="agy" className="shrink-0">
              {t("install.tabs.agy")}
            </TabsTrigger>
            <TabsTrigger value="pi" className="shrink-0">
              {t("install.tabs.pi")}
            </TabsTrigger>
            <TabsTrigger value="dsh" className="shrink-0">
              {t("install.tabs.dsh")}
            </TabsTrigger>
            <TabsTrigger value="opencode" className="shrink-0">
              {t("install.tabs.opencode")}
            </TabsTrigger>
            <TabsTrigger value="openclaw" className="shrink-0">
              {t("install.tabs.openClaw")}
            </TabsTrigger>
            <TabsTrigger value="hermes" className="shrink-0">
              {t("install.tabs.hermes")}
            </TabsTrigger>
            <TabsTrigger value="other" className="shrink-0">
              {t("install.tabs.other")}
            </TabsTrigger>
          </TabsList>

          {/* Claude Code Tab */}
          <TabsContent value="claude-code" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.claudeCode.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.claudeCode.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.claudeCode.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents claude`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.claudeCode.step2Tip")}
              </p>
            </div>
          </TabsContent>

          {/* Codex Tab */}
          <TabsContent value="codex" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.codex.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.codex.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.codex.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents codex`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.codex.step2Tip")}
              </p>
            </div>

          </TabsContent>

          {/* TRAE CLI Tab */}
          <TabsContent value="trae" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.trae.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.trae.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.trae.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents trae`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.trae.step2Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.trae.step3Title")}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t("install.trae.step3Desc")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.trae.step4Title")}
              </h3>
              <CodeBlock language="bash" code="chorus daemon --agent trae" />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.trae.step4Tip")}
              </p>
            </div>
          </TabsContent>

          {/* Kiro Tab */}
          <TabsContent value="kiro" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.kiro.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.kiro.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.kiro.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents kiro`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.kiro.step2Tip")}
              </p>
            </div>

            {profileStep}
          </TabsContent>

          {/* Antigravity CLI (agy) Tab */}
          <TabsContent value="agy" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.agy.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`curl -fsSL https://antigravity.google/cli/install.sh | bash\nagy --version`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.agy.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.agy.step2Title")}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t("install.agy.step2Desc")}{" "}
                <a
                  href="https://github.com/Chorus-AIDLC/Chorus/blob/main/docs/CONNECT_AGY.md"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary underline-offset-4 hover:underline"
                >
                  {t("install.agy.step2Link")}
                </a>
              </p>
              <CodeBlock language="bash" code="agy models" />
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.agy.step3Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"\nnpm install -g @chorus-aidlc/chorus\nchorus agents add --agents agy`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.agy.step3Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.agy.step4Title")}
              </h3>
              <CodeBlock language="bash" code="chorus daemon --agent agy" />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.agy.step4Tip")}
              </p>
            </div>
          </TabsContent>

          {/* Pi Tab */}
          <TabsContent value="pi" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.pi.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.pi.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.pi.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents pi`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.pi.step2Tip")}
              </p>
            </div>

            {profileStep}
          </TabsContent>

          {/* dsh Tab */}
          <TabsContent value="dsh" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.dsh.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.dsh.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.dsh.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code="dsh plugin --profile <name> add @chorus-aidlc/chorus-dsh -w"
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.dsh.step2Tip", { name: "<name>" })}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.dsh.step3Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents dsh --dsh-profile <name>`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.dsh.step3Tip", { name: "<name>" })}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.dsh.step4Title")}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t("install.dsh.step4Desc", { name: "<name>" })}
              </p>
            </div>
          </TabsContent>

          {/* OpenCode Tab */}
          <TabsContent value="opencode" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.opencode.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.opencode.step1Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.opencode.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`npm install -g @chorus-aidlc/chorus\nchorus agents add --agents opencode`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.opencode.step2Tip")}
              </p>
            </div>

            {profileStep}

            {/* Troubleshooting collapsible */}
            <Collapsible>
              <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors">
                <ChevronDown className="size-4 transition-transform duration-200 [[data-state=open]>&]:rotate-180" />
                {t("install.opencode.troubleshootingTitle")}
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mt-2 space-y-2">
                  <div className="rounded-md border border-amber-500/20 bg-amber-500/5 p-3">
                    <p className="text-sm font-medium text-amber-600 dark:text-amber-400">
                      {t("install.opencode.issueCache.title")}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t("install.opencode.issueCache.fix")}
                    </p>
                  </div>
                  <div className="rounded-md border border-amber-500/20 bg-amber-500/5 p-3">
                    <p className="text-sm font-medium text-amber-600 dark:text-amber-400">
                      {t("install.opencode.issueEnv.title")}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t("install.opencode.issueEnv.fix")}
                    </p>
                  </div>
                  <div className="rounded-md border border-amber-500/20 bg-amber-500/5 p-3">
                    <p className="text-sm font-medium text-amber-600 dark:text-amber-400">
                      {t("install.opencode.issueCheckin.title")}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {t("install.opencode.issueCheckin.fix")}
                    </p>
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </TabsContent>

          {/* OpenClaw Tab */}
          <TabsContent value="openclaw" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.openClaw.step1Title")}
              </h3>
              <CodeBlock
                language="bash"
                code="openclaw plugins install @chorus-aidlc/chorus-openclaw-plugin"
              />
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.openClaw.step2Title")}
              </h3>
              <CodeBlock
                language="json"
                code={`{
  "hooks": { "enabled": true, "token": "<your-token>" },
  "plugins": {
    "enabled": true,
    "entries": {
      "chorus-openclaw-plugin": {
        "enabled": true,
        "config": {
          "chorusUrl": "${origin}",
          "apiKey": "${displayKey}",
          "autoStart": true
        }
      }
    }
  }
}`}
              />
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.openClaw.step3Title")}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t("install.openClaw.step3Desc")}
              </p>
            </div>

            {/* Troubleshooting collapsible */}
            <Collapsible>
              <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors">
                <ChevronDown className="size-4 transition-transform duration-200 [[data-state=open]>&]:rotate-180" />
                {t("install.openClaw.troubleshootingTitle")}
              </CollapsibleTrigger>
              <CollapsibleContent>
                <div className="mt-2 rounded-md border border-amber-500/20 bg-amber-500/5 p-3">
                  <p className="text-sm font-medium text-amber-600 dark:text-amber-400">
                    {t("install.openClaw.troubleshootingError")}
                  </p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {t("install.openClaw.troubleshootingFix")}
                  </p>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </TabsContent>

          {/* Hermes Tab */}
          <TabsContent value="hermes" className="mt-4 space-y-4">
            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.hermes.step1Title")}
              </h3>
              <p className="mb-2 text-sm text-muted-foreground">
                {t("install.hermes.step1Desc")}{" "}
                <a
                  href="https://hermes-agent.nousresearch.com/docs/getting-started/installation"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary underline-offset-4 hover:underline"
                >
                  {t("install.hermes.step1Link")}
                </a>
              </p>
              <CodeBlock language="bash" code="hermes --version" />
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.hermes.step2Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`export CHORUS_URL="${origin}"\nexport CHORUS_API_KEY="${displayKey}"\nnpm install -g @chorus-aidlc/chorus\ncd /path/to/your/repo\nchorus agents add --agents hermes`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.hermes.step2Tip")}
              </p>
            </div>

            <div>
              <h3 className="mb-2 text-sm font-medium text-foreground">
                {t("install.hermes.step3Title")}
              </h3>
              <CodeBlock
                language="bash"
                code={`hermes gateway install
hermes gateway start`}
              />
              <p className="mt-2 text-xs text-muted-foreground">
                {t("install.hermes.step3Tip")}
              </p>
            </div>
          </TabsContent>

          {/* Other Agents Tab */}
          <TabsContent value="other" className="mt-4 space-y-4">
            <p className="text-sm text-muted-foreground">
              {t("install.other.description")}
            </p>
            <CodeBlock
              code={`Please install and configure the Chorus AI-DLC collaboration platform.

Chorus URL: ${origin}
API Key: ${displayKey}

Read the setup instructions from:
${origin}/skill/chorus/SKILL.md

Follow the "Setup" section to configure the MCP server,
then call chorus_checkin() to verify the connection.`}
            />
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}
