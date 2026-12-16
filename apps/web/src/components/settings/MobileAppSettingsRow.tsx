import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt(
        "A compatible mobile app can connect to this server from a phone or tablet. Create a pairing link in Settings → Sharing & access and scan it with the app.",
      )}
    />
  );
}
