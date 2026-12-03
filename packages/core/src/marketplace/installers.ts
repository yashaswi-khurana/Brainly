export * as MarketplaceInstallers from "./installers.js"

import type { MarketplaceInstaller } from "./installer.js"
import { MarketplaceMcp } from "./mcp.js"
import { MarketplaceSkill } from "./skill.js"

export const installers: MarketplaceInstaller.InstallerMap = {
  mcp: MarketplaceMcp.installer,
  skill: MarketplaceSkill.installer,
  bundle: MarketplaceSkill.installer,
}
