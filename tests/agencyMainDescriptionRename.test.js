// Changing an agency's abbreviation updates the Main channel's automatic
// description ("All <ABBR> Members") and keeps one an admin wrote.
const assert = require("assert");
const directoryRepo = require("../services/directoryRepo.service");
const groupsSvc = require("../services/groups.service");
const { _renameAgencyTakGroups } = require("../services/agencyAbbrevRename.service");

const group = (pk, name, description) => ({
  pk, name, attributes: { created_type: "Agency", created_type_detail: "Mt Police", private: "no", description },
});
directoryRepo.searchGroupsPaged = async () => ({
  groups: [
    group("1", "tak_MTPD Main", "All MTPD Members"),
    group("2", "tak_MTPD Main_READ", "Everyone, listen only"),
    group("3", "tak_MTPD Drones", undefined),
    group("4", "tak_MTPD Main_WRITE", "All MTPD Members"),
    group("5", "tak_MTPD Operations", "All MTPD Members"), // an admin's own words
  ],
});
const patched = {};
groupsSvc.patchGroupNameAndCn = async (_id, name, o) => { patched[name] = o.attributes.description; };

(async () => {
  await _renameAgencyTakGroups("Mt Police", "MTPD", "MPD");
  assert.deepStrictEqual(patched, {
    "tak_MPD Main": "All MPD Members",
    "tak_MPD Main_READ": "Everyone, listen only",
    "tak_MPD Drones": undefined,
    "tak_MPD Main_WRITE": "All MPD Members",
    "tak_MPD Operations": "All MTPD Members",
  });
  console.log("agencyMainDescriptionRename.test.js: ok");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
