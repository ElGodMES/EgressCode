import { createFileRoute, redirect } from "@tanstack/react-router";

import { SettingsPageContainer } from "../components/settings/settingsLayout";
import { searchableSetting } from "../components/settings/settingsSearch";
import { SimMemoryLedgerPanel } from "../components/settings/simMemory/SimMemoryLedgerPanel";
import {
  resolveMemoryLedgerBeforeLoadRedirect,
  validateMemoryLedgerSearch,
} from "../components/settings/simMemory/simMemoryLedger.logic";

export const Route = createFileRoute("/_chat/settings/memory")({
  validateSearch: validateMemoryLedgerSearch,
  beforeLoad: ({ location, search }) => {
    const href = resolveMemoryLedgerBeforeLoadRedirect({ searchStr: location.searchStr, search });
    if (href !== null) {
      throw redirect({ href: location.hash ? `${href}#${location.hash}` : href, replace: true });
    }
  },
  component: SettingsMemoryRoute,
});

function SettingsMemoryRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <SettingsPageContainer width="wide">
      <div id={searchableSetting("sim-memory").id} tabIndex={-1}>
        <SimMemoryLedgerPanel
          search={search}
          onSearchChange={(updater, options) => {
            void navigate({
              search: updater,
              ...(options?.replace === undefined ? {} : { replace: options.replace }),
              hash: true,
              hashScrollIntoView: false,
              resetScroll: false,
            });
          }}
        />
      </div>
    </SettingsPageContainer>
  );
}
