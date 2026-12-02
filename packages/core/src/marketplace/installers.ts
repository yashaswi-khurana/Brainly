export * as MarketplaceInstallers from "./installers.js"

import type { MarketplaceInstaller } from "./installer.js"
import { MarketplaceSkill } from "./skill.js"

export const installers: MarketplaceInstaller.InstallerMap = {
  skill: MarketplaceSkill.installer,
  bundle: MarketplaceSkill.installer,
}
