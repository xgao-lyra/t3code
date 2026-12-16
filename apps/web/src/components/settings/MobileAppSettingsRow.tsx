import { useGT } from "gt-react";

import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt`To use Harbor Code on your phone, first enable a trusted network route. Create a pairing link in Sharing & access and open it in your phone’s browser. Keep the link private.`}
    />
  );
}
