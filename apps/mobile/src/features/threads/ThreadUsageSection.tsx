import type { ScopedThreadRef } from "@egresscode/contracts";
import { formatThreadUsageMetrics } from "@egresscode/client-runtime/state/usage";
import { formatDuration } from "@egresscode/shared/orchestrationTimingCopy";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { useEnvironmentQuery } from "../../state/query";
import { threadUsageAtom } from "../../state/threads";

export function ThreadUsageSection(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const { data, error, isPending } = useEnvironmentQuery(threadUsageAtom(props.threadRef));
  const usage = error === null ? data : null;
  const title = gt("Thread usage");

  if (usage === null || usage.turnCount === 0) {
    return (
      <View className="mx-4 mb-4">
        <ListSection title={title}>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            {error !== null && !isPending
              ? gt("Thread usage is unavailable.")
              : usage === null
                ? gt("Loading usage…")
                : gt("No provider turns recorded yet.")}
          </Text>
        </ListSection>
      </View>
    );
  }

  const number = new Intl.NumberFormat(locale);
  const notRecorded = gt("Not recorded");
  const totalTokens =
    usage.inputTokens !== null && usage.outputTokens !== null
      ? usage.inputTokens + usage.outputTokens
      : null;
  const metrics = formatThreadUsageMetrics(usage, locale);
  const rows = [
    {
      id: "input",
      label: gt("Input tokens"),
      value: usage.inputTokens === null ? notRecorded : number.format(usage.inputTokens),
    },
    {
      id: "output",
      label: gt("Output tokens"),
      value: usage.outputTokens === null ? notRecorded : number.format(usage.outputTokens),
    },
    ...(usage.reasoningTokens > 0
      ? [
          {
            id: "reasoning",
            label: gt("Reasoning (in output)"),
            value: number.format(usage.reasoningTokens),
          },
        ]
      : []),
    ...(totalTokens === null
      ? []
      : [{ id: "total", label: gt("Total tokens"), value: number.format(totalTokens) }]),
    {
      id: "time",
      label: gt("Turn time"),
      value:
        usage.durationMs === null
          ? notRecorded
          : usage.durationMs === 0
            ? gt("{ms}ms", { ms: 0 })
            : formatDuration(usage.durationMs, m),
    },
    ...(usage.countedTurns > 0
      ? [
          { id: "cost", label: gt("Cost"), value: metrics.cost ?? gt("Unavailable") },
          {
            id: "cachedInput",
            label: gt("Cached input (in input)"),
            value: metrics.cachedTokens ?? notRecorded,
          },
          {
            id: "savings",
            label: gt("Cache savings"),
            value: metrics.savings ?? gt("Unavailable"),
          },
        ]
      : []),
  ];
  const coverage = [
    ...(usage.countedTurns < usage.turnCount
      ? [
          gt("Tokens reported for {recorded} of {total} turns.", {
            recorded: number.format(usage.countedTurns),
            total: number.format(usage.turnCount),
          }),
        ]
      : []),
    ...(usage.timedTurns < usage.turnCount
      ? [
          gt("Time recorded for {recorded} of {total} turns.", {
            recorded: number.format(usage.timedTurns),
            total: number.format(usage.turnCount),
          }),
        ]
      : []),
  ];

  return (
    <View className="mx-4 mb-4">
      <ListSection title={title} footer={coverage.join("\n")}>
        {rows.map(({ id, label, value }) => (
          <View key={id} className="min-h-11 flex-row items-center justify-between gap-3 px-4 py-2">
            <Text className="shrink text-sm text-foreground">{label}</Text>
            <Text className="text-sm tabular-nums text-foreground-muted">{value}</Text>
          </View>
        ))}
      </ListSection>
    </View>
  );
}
