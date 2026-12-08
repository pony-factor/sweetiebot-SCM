
import sys as _sb_sys
from pathlib import Path as _sb_path
for _sb_parent in _sb_path(__file__).resolve().parents:
    _sb_scripts = (_sb_parent if (_sb_parent / 'importaliases.py').is_file()
                   else _sb_parent / 'scripts')
    if (_sb_scripts / 'importaliases.py').is_file():
        if str(_sb_scripts) not in _sb_sys.path:
            _sb_sys.path.insert(0, str(_sb_scripts))
        import importaliases
        importaliases.install()
        break

import json
import unittest

import branch_names


class BranchNamePackTests(unittest.TestCase):
    def test_builtin_catalog_excludes_known_scrape_artifacts(self):
        catalog = branch_names.load_catalog()
        names = {
            name
            for pack in catalog["packs"]
            for name in pack["names"]
        }
        for noisy in (
            "executive-producer-story-editornicole-dubuc",
            "knowledgeable-shopperwhite-lightning",
            "cruise-pony-3forceful-parent-ponysun-cloche",
            "alicorn-royal-guards",
            "game-playin-schoolponybutton-mash",
            "janitor-ponyclean-sweep",
            "magical-ponycelena",
            "the-tenth-doctor-doctor-whooves-3",
            "wavy-haired-pegasusthe-tenth-doctor-doctor-whooves-3",
        ):
            self.assertNotIn(noisy, names)

    def test_g4_catalog_excludes_undepicted_joke_names(self):
        catalog = branch_names.load_catalog()
        names = {
            name for pack in catalog["packs"] for name in pack["names"]
        }
        self.assertNotIn("blazing-donut-glaze", names)

    def test_trixie_uses_full_name_as_canonical_branch_slug(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        mares = packs["g4-mares"]["names"]
        all_names = [name for pack in catalog["packs"] for name in pack["names"]]

        self.assertIn("trixie-lulamoon", mares)
        self.assertEqual(all_names.count("trixie-lulamoon"), 1)
        self.assertNotIn("trixie", all_names)
        self.assertNotIn("princess-trixie", all_names)

    def test_hoo_far_has_a_hyphenated_canonical_slug(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        stallions = packs["g4-stallions"]

        self.assertIn("hoo-far", stallions["names"])
        self.assertNotIn("hoofar", stallions["names"])
        self.assertNotIn("aliases", stallions)
        self.assertEqual(stallions["displayNames"]["hoo-far"], "Hoo'Far")
        self.assertEqual(sum("hoo-far" in p["names"] for p in catalog["packs"]), 1)

    def test_doctor_titles_use_full_prefix_without_legacy_aliases(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        expected = {
            "g4-mares": ("fauna",),
            "g4-stallions": ("caballeron", "hooves", "horse", "steth", "whooves"),
            "idw-comics": ("philly", "greymare"),
        }
        for pack_id, suffixes in expected.items():
            pack = packs[pack_id]
            for suffix in suffixes:
                old_name, full_name = f"dr-{suffix}", f"doctor-{suffix}"
                if suffix == "horse":
                    # Dr. Horse (Doc Top) is a different Earth pony from
                    # Doctor Horse, Rainbow Dash's unicorn physician.
                    full_name = "doc-top"
                self.assertNotIn(old_name, pack["names"])
                self.assertIn(full_name, pack["names"])
                self.assertNotIn("aliases", pack)
        self.assertIn("doctor-horse", packs["g4-stallions"]["names"])
        self.assertIn("doc-top", packs["g4-stallions"]["names"])
        self.assertNotIn("doctor-horse-doc-top", packs["g4-stallions"]["names"])
        all_names = [name for pack in catalog["packs"] for name in pack["names"]]
        self.assertEqual(all_names.count("doctor-horse"), 1)
        self.assertEqual(all_names.count("doc-top"), 1)
        self.assertFalse(any(name.startswith("dr-") for name in all_names))
        self.assertEqual(len(all_names), len(set(all_names)))

    def test_retired_scrape_artifacts_are_not_selectable(self):
        catalog = branch_names.load_catalog()
        all_names = [n for pack in catalog["packs"] for n in pack["names"]]
        names = set(all_names)
        aliases = {
            old: target
            for pack in catalog["packs"]
            for old, target in pack.get("aliases", {}).items()
        }
        expected = {
            "magical-ponycelena": "celena",
            "athletic-dancerflashdancer": "flashdancer",
            "builder-ponyambrosia": "ambrosia",
            "clerkraspberry-vinaigrette": "raspberry-vinaigrette",
            "inquisitive-shopperrainbowshine": "rainbowshine",
            "librarianamethyst-maresbury": "amethyst-maresbury",
            "masseuse-ponyquake": "quake-masseuse",
            "posh-ponycayenne": "cayenne-canterlot",
            "pushy-ponyturf": "turf",
            "salesponyjasmine-leaf": "jasmine-leaf",
            "serene-dignitaryimmemoria": "immemoria",
            "announcer-ponymadden": "madden",
            "astro-ponyneptunio": "neptunio",
            "caballerons-bandolerobiff": "biff",
            "caballerons-brigandrogue": "rogue",
            "caballerons-thugwithers": "withers",
            "clumsy-clownsponypratfall": "pratfall",
            "coloraturas-stylistlimelight": "limelight",
            "dancing-clownsponycaramel": "caramel",
            "elite-ponyponet": "ponet",
            "emt-ponyhermes": "hermes",
            "eyeshade-ponykarat": "karat",
            "henchponypickpocket": "pickpocket",
            "horticultural-pegasusevergreen": "evergreen",
            "messy-stallionpigpen": "pigpen",
            "pegasus-dadnightjar": "nightjar",
            "sandbars-dadbeachcomber": "beachcomber",
            "security-guardlockdown": "lockdown",
            "snide-bullyscore": "score",
            "train-conductorsteamer": "steamer",
            "conductorall-aboard": "all-aboard",
            "clever-schoolponyboysenberry": "boysenberry",
            "rookie-archaeologistgentiana": "gentiana",
            "the-great-and-powerfultwily": "twily",
            "bellhopluggage-cart": "luggage-cart",
            "cabbiepronto": "pronto",
            "captainblow-dry": "blow-dry",
            "officerquick-trim": "quick-trim",
            "shopkeeperburlap": "burlap",
            "soldierneon-brush": "neon-brush",
            "purpletastic-purpleskies": "purpleskies",
        }
        self.assertFalse(aliases)
        self.assertNotIn("flim-and-flam", names)
        for name in ("flim", "flam"):
            self.assertEqual(all_names.count(name), 1)
        self.assertEqual(len(expected), 41)
        self.assertEqual(len(set(expected.values())), 41)
        for old, target in expected.items():
            self.assertNotIn(old, names)
            self.assertNotIn(old, aliases)
            self.assertEqual(
                all_names.count(target), 1,
                f"{target} must occur exactly once across every built-in pony pack",
            )
        mares = next(pack for pack in catalog["packs"] if pack["id"] == "g4-mares")
        self.assertIn("frazzle-rock", mares["names"])
        self.assertEqual(all_names.count("frazzle-rock"), 1)
        self.assertIn("pretzel-twist", mares["names"])
        self.assertEqual(all_names.count("pretzel-twist"), 1)
        for retired in ("pretzel", "nasal-pony", "nasal-ponypretzel"):
            self.assertNotIn(retired, names)
            self.assertNotIn(retired, aliases)
        self.assertEqual(mares["displayNames"]["quake-masseuse"], "Quake")
        self.assertEqual(mares["displayNames"]["cayenne-canterlot"], "Cayenne")

    def test_rejects_invalid_imported_alias_metadata(self):
        bad_packs = [
            {"id": "bad", "label": "Bad", "names": ["true"], "aliases": {"old": "true"}},
            {"id": "bad", "label": "Bad", "names": ["true"], "aliases": {"bad": "unknown"}},
            {"id": "bad", "label": "Bad", "names": ["true"], "aliases": {"true": "true"}},
            {"id": "bad", "label": "Bad", "names": ["true"], "displayNames": {"missing": "Wrong"}},
        ]
        for pack in bad_packs:
            with self.subTest(pack=pack), self.assertRaises(ValueError):
                branch_names.parse_imported_packs(json.dumps(pack))

    def test_same_name_uses_g4_instead_of_g5(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        g4_names = {
            name
            for pack in catalog["packs"] if pack["id"].startswith("g4-") or pack["id"] == "rainbow-roadtrip"
            for name in pack["names"]
        }
        g5_names = {
            name
            for pack in catalog["packs"] if pack["id"].startswith("g5-")
            for name in pack["names"]
        }
        preferred_g4 = {
            "blue-belle": "g4-mares",
            "jade": "g4-mares",
            "minty": "g4-mares",
            "primrose": "g4-mares",
            "comet-tail": "g4-stallions",
            "pickle-barrel": "rainbow-roadtrip",
        }
        all_names = [
            name for pack in catalog["packs"] for name in pack["names"]
        ]
        self.assertTrue(g4_names.isdisjoint(g5_names), "G4 names take priority over G5.")
        self.assertEqual(len(all_names), len(set(all_names)), "Each branch name must appear only once.")
        for name, pack_id in preferred_g4.items():
            self.assertIn(name, packs[pack_id]["names"])
            self.assertNotIn(name, g5_names)
            self.assertEqual(all_names.count(name), 1)

    def test_rainbow_roadtrip_pack_is_unique_and_enabled_by_default(self):
        import toolkit_settings

        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        expected = {
            "barley-barrel", "grandpa-skies", "kerfuffle", "moody-root",
            "mr-hoofington", "mrs-hoofington", "petunia-petals",
            "pickle-barrel", "sunny-skies", "torque-wrench", "trout-pony",
        }
        roadtrip = packs["rainbow-roadtrip"]
        self.assertEqual(roadtrip["label"], "Rainbow Roadtrip")
        self.assertEqual(set(roadtrip["names"]), expected)
        for pack_id, pack in packs.items():
            if pack_id != "rainbow-roadtrip":
                self.assertTrue(
                    expected.isdisjoint(pack["names"]),
                    f"Rainbow Roadtrip names must not remain in {pack_id}",
                )

        defaults = toolkit_settings.DEFAULT_SETTINGS["branchNameDisabledPacks"]
        runtime = branch_names.resolve_runtime_settings(
            {"branchNameDisabledPacks": defaults}
        )
        self.assertNotIn("rainbow-roadtrip", runtime["branchNameDisabledPacks"])
        runtime = branch_names.resolve_runtime_settings(
            {"branchNameDisabledPacks": defaults + ",rainbow-roadtrip"}
        )
        self.assertIn("rainbow-roadtrip", runtime["branchNameDisabledPacks"])

    def test_builtin_catalog_has_unique_names_within_each_pack(self):
        catalog = branch_names.load_catalog()
        for pack in catalog["packs"]:
            self.assertEqual(
                len(pack["names"]),
                len(set(pack["names"])),
                f"{pack['id']} contains duplicate branch-name slugs",
            )

    def test_tamers_and_chrysalis_full_names(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        all_names = {
            name
            for pack in catalog["packs"]
            for name in pack["names"]
        }

        self.assertIn("queen-chrysalis", packs["g4-creatures"]["names"])
        self.assertNotIn("chrysalis", packs["g4-creatures"]["names"])
        for diamond_dog in ("rover", "fido", "spot"):
            self.assertIn(diamond_dog, packs["g4-creatures"]["names"])
        self.assertIn("greta", packs["g4-creatures"]["names"])
        for name in ("fractured", "dazzle-feather", "starsong"):
            self.assertIn(name, packs["tamers12345"]["names"])
        self.assertNotIn("lauren-faust", all_names)

    def test_g5_remaining_is_comprehensive_without_changing_tamers(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        remaining = set(packs["g5-remaining"]["names"])

        self.assertEqual(len(packs["g5-remaining"]["names"]), 187)
        for name in (
            "arpeggia",
            "fretlock",
            "jam-donut",
            "sparky-sparkeroni",
            "opaline-arcana",
            "queen-haven",
            "alphabittle-blossomforth",
            "comet",
            "leaf-dragon",
            "violette-rainbow",
            "tracy-tailspin",
            "princess-anemone",
            "sky-scoop",
            "goldie-fortune",
            "scout-kindheart",
        ):
            self.assertIn(name, remaining)

        self.assertEqual(
            packs["tamers12345"]["names"],
            [
                "flawless-sparklemoon",
                "fractured",
                "care-package",
                "future-soarin",
                "friendship",
                "arinos",
                "dazzle-feather",
                "skye-silver",
                "starsong",
                "parcelcore",
                "professor-kirin",
                "bobby-moonbeam",
                "professor-majorchord",
                "astro-novalite",
                "apple-bottom",
            ],
        )
        self.assertNotIn("dazzle-feather", remaining)
        self.assertNotIn("skye-silver", remaining)
        self.assertTrue(
            remaining.isdisjoint(packs["tamers12345"]["names"]),
            "G5 remaining must not duplicate Tamers12345 branch-name slugs",
        )

        g4_names = {
            name
            for pack_id in ("g4-mares", "g4-stallions", "g4-fillies", "g4-colts", "g4-creatures")
            for name in packs[pack_id]["names"]
        }
        for name in (
            "alphabittle-blossomforth",
            "argyle-starshine",
            "jazz-hooves",
            "phyllis-cloverleaf",
            "posey-bloom",
            "queen-haven",
            "sprout-cloverleaf",
            "thunder-flap",
            "zoom-zephyrwing",
        ):
            self.assertNotIn(name, g4_names)


    def test_g4_pets_are_unique_and_disabled_by_default(self):
        import toolkit_settings

        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        pets = packs["g4-pets"]
        self.assertEqual(pets["label"], "G4 pets")
        self.assertEqual(set(pets["names"]), {
            "angel", "constance", "gummy", "harry-bear", "opalescence",
            "owlowiscious", "peewee", "philomena", "tank", "winona",
            "tiberius", "ripley", "albus", "quincy", "bunny",
            "ray", "boulder",
            "hummingway", "elizabeak", "henrita", "judy", "edgar",
            "castor", "pollux", "firebrand", "denise", "smoky-jr",
        })
        self.assertEqual(len(pets["names"]), len(set(pets["names"])))
        self.assertNotIn("g4-pets-creatures", packs)
        self.assertIn("spike", packs["g4-creatures"]["names"])
        self.assertIn("steven-magnet", packs["g4-creatures"]["names"])
        for pack_id, other_pack in packs.items():
            if pack_id != "g4-pets":
                self.assertTrue(
                    set(pets["names"]).isdisjoint(other_pack["names"]),
                    f"Duplicate branch-name slug in {pack_id}",
                )

        defaults = toolkit_settings.DEFAULT_SETTINGS["branchNameDisabledPacks"]
        self.assertIn("g4-pets", branch_names.parse_pack_id_list(defaults))
        runtime = branch_names.resolve_runtime_settings({
            "branchNameDisabledPacks": defaults,
        })
        self.assertIn("g4-pets", runtime["branchNameDisabledPacks"])
        enabled = ",".join(
            pack_id for pack_id in branch_names.parse_pack_id_list(defaults)
            if pack_id != "g4-pets"
        )
        runtime = branch_names.resolve_runtime_settings({
            "branchNameDisabledPacks": enabled,
        })
        self.assertNotIn("g4-pets", runtime["branchNameDisabledPacks"])

    def test_g4_caricatures_include_notable_ponies_and_are_enabled_by_default(self):
        import toolkit_settings

        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        expected = [
            "chancellor-puddinghead",
            "clover-the-clever",
            "commander-hurricane",
            "princess-platinum",
            "private-pansy",
            "smart-cookie",
            "fili-second",
            "humdrum",
            "masked-matter-horn",
            "mistress-mare-velous",
            "radiance",
            "saddle-rager",
            "zapp",
            "smash-fortune",
            "grogar",
            "plainity",
        ]
        self.assertEqual(packs["g4-caricatures"]["label"], "G4 caricatures")
        self.assertTrue(
            set(expected).issubset(packs["g4-caricatures"]["names"]),
            "Canonical founders and Power Ponies must stay available",
        )
        self.assertEqual(
            len(packs["g4-caricatures"]["names"]),
            len(set(packs["g4-caricatures"]["names"])),
        )
        self.assertIn("wind-rider", packs["g4-stallions"]["names"])
        self.assertNotIn("wind-rider", packs["g4-caricatures"]["names"])
        self.assertNotIn("g4-founders-power-ponies", packs)
        for pack_id, pack in packs.items():
            if pack_id != "g4-caricatures":
                self.assertTrue(set(packs["g4-caricatures"]["names"]).isdisjoint(pack["names"]), pack_id)
        default_disabled = toolkit_settings.DEFAULT_SETTINGS["branchNameDisabledPacks"]
        settings = branch_names.resolve_runtime_settings(
            {"branchNameDisabledPacks": default_disabled}
        )
        self.assertNotIn("g4-caricatures", settings["branchNameDisabledPacks"])

    def test_hearths_warming_tail_story_characters_use_caricatures_pack(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        story_characters = (
            "snowfall-frost",
            "snowdash",
            "flutterholly",
            "merry",
            "professor-flintheart",
            "chimney-dust",
            "little-match",
        )
        for slug in story_characters:
            self.assertEqual(
                [pack["id"] for pack in catalog["packs"] if slug in pack["names"]],
                ["g4-caricatures"],
                f"{slug} must be exclusive to the G4 caricatures pack",
            )

        # Recurring Sherlock-inspired and background ponies stay in their original packs.
        preserved = {
            "natural-deduction": "g4-stallions",
            "modus-ponens": "g4-stallions",
            "rotten-apple": "g4-stallions",
            "dinky-doo": "g4-fillies",
            "cotton-cloudy": "g4-fillies",
            "liza-doolots": "g4-fillies",
            "featherweight": "g4-colts",
            "octavia-melody": "g4-mares",
        }
        for slug, expected_pack in preserved.items():
            self.assertEqual(
                [pack["id"] for pack in catalog["packs"] if slug in pack["names"]],
                [expected_pack],
            )

        for spirit in (
            "spirit-of-hearths-warming-past",
            "spirit-of-hearths-warming-presents",
            "spirit-of-hearths-warming-yet-to-come",
        ):
            self.assertNotIn(spirit, packs["g4-caricatures"]["names"])

    def test_historical_wonderbolts_are_in_g4_caricatures(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        historical_wonderbolts = (
            "general-firefly",
            "purple-dart",
            "admiral-fairweather",
            "commander-easyglider",
            "fairy-flight",
            "general-flash",
            "flair-dmare",
        )
        for slug in historical_wonderbolts:
            self.assertEqual(
                [pack["id"] for pack in catalog["packs"] if slug in pack["names"]],
                ["g4-caricatures"],
                f"{slug} must be exclusive to the G4 caricatures pack",
            )
        self.assertEqual(
            len(packs["g4-caricatures"]["names"]),
            len(set(packs["g4-caricatures"]["names"])),
        )

    def test_missing_g4_characters_use_canonical_packs(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        assignments = {
            "grogar": "g4-caricatures",
            "plainity": "g4-caricatures",
            "lord-tirek": "g4-creatures",
            "scorpan": "g4-creatures",
            "forward-thinking-friendship-student": "g4-mares",
            "coiffed-waiter-pony": "g4-stallions",
        }
        for slug, pack_id in assignments.items():
            self.assertIn(slug, packs[pack_id]["names"])
            self.assertNotIn("sources", packs[pack_id], "Reference URLs moved to Kefania")
            self.assertEqual(
                [pack["id"] for pack in catalog["packs"] if slug in pack["names"]],
                [pack_id],
            )
        self.assertIn("wind-rider", packs["g4-stallions"]["names"])
        self.assertNotIn("wind-rider", packs["g4-caricatures"]["names"])

    def test_legacy_g4_pack_id_keeps_saved_enable_disable_preferences(self):
        self.assertEqual(
            branch_names.parse_pack_id_list("g4-founders-power-ponies,g4-characters,g4-caricatures"),
            ["g4-caricatures"],
        )
        for legacy_id in ("g4-founders-power-ponies", "g4-characters"):
            disabled = branch_names.resolve_runtime_settings(
                {"branchNameDisabledPacks": legacy_id}
            )
            self.assertIn("g4-caricatures", disabled["branchNameDisabledPacks"])
            enabled = branch_names.resolve_runtime_settings(
                {"branchNameEnabledPacks": legacy_id}
            )
            self.assertNotIn("g4-caricatures", enabled["branchNameDisabledPacks"])

    def test_g4_stallions_use_full_wacky_hair_day_and_spray_name(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        names = packs["g4-stallions"]["names"]

        self.assertIn("wacky-hair-day-and-spray", names)
        self.assertNotIn("day-and-spray", names)

    def test_bowling_pony_walter_uses_clean_branch_name(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        stallions = packs["g4-stallions"]["names"]

        for name in (
            "jeff-letrotski",
            "walter",
            "theodore-donald-donny-kerabatsos",
            "jesus-pezuna",
        ):
            self.assertIn(name, stallions)
        self.assertNotIn("bowling-ponywalter", stallions)
        self.assertEqual(
            sum("walter" in pack["names"] for pack in catalog["packs"]),
            1,
        )

    def test_pony_life_names_are_separate_from_g4_packs(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        pony_life_names = {
            "april-shower",
            "bone-pony",
            "butterscotch",
            "buttershy",
            "cha-cha",
            "chamomilia",
            "cotton-candy",
            "cottony-sweet",
            "curtain-call",
            "derek",
            "dishwater-slog",
            "fizzleshake",
            "gardenia-glow",
            "grey-skies",
            "gusty",
            "hothoof",
            "jupiter",
            "karen-caring",
            "lilith",
            "lime-time",
            "matt",
            "natalie",
            "noctula",
            "octavio-pie",
            "pineapple-salsa",
            "potion-nova",
            "pulverizer",
            "rainbow-hip",
            "rainstorm",
            "saddle-bags",
            "saguaro",
            "skull-pony",
            "smallfry",
            "spring-parade",
            "surfs-up",
            "taffy",
            "teacup",
            "tiptop",
            "zesty",
        }

        self.assertTrue(pony_life_names.issubset(packs["pony-life"]["names"]))

        g4_names = {
            name
            for pack in catalog["packs"]
            if pack["id"].startswith("g4-")
            for name in pack["names"]
        }
        self.assertTrue(pony_life_names.isdisjoint(g4_names))

    def test_g4_royal_creatures_and_idw_king_are_in_correct_packs(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        creatures = set(packs["g4-creatures"]["names"])
        stallions = set(packs["g4-stallions"]["names"])
        comics = set(packs["idw-comics"]["names"])

        for name in ("king-grover", "ocean-flow", "sky-beak", "chief-thunderhooves"):
            self.assertIn(name, creatures)
        self.assertNotIn("sky-beak", stallions)
        self.assertIn("king-aspen", comics)
        self.assertTrue(creatures.isdisjoint(comics))
        for name in ("king-grover", "ocean-flow", "sky-beak", "king-aspen"):
            self.assertEqual(
                sum(name in pack["names"] for pack in catalog["packs"]),
                1,
                f"{name} must have one canonical pack",
            )

    def test_idw_comics_pack_covers_named_comic_roster(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        names = packs["idw-comics"]["names"]

        self.assertEqual(len(names), 296)
        for name in (
            "acacia-pie",
            "accord",
            "captain-hoofbeard",
            "emperor-incitatus",
            "radiant-hope",
            "shadow-lock",
            "sweet-cream-scoops",
            "winter-comet",
        ):
            self.assertIn(name, names)
        self.assertNotIn("humdrum", names)
        self.assertFalse(any("unnamed" in name for name in names))

    def test_accord_is_exclusive_to_idw_comics(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        self.assertIn("accord", packs["idw-comics"]["names"])
        self.assertEqual(
            sum("accord" in pack["names"] for pack in catalog["packs"]),
            1,
        )

    def test_princess_amore_is_idw_exclusive(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        self.assertIn("princess-amore", packs["idw-comics"]["names"])
        self.assertNotIn("princess-amore", packs["g4-mares"]["names"])
        self.assertEqual(
            sum("princess-amore" in pack["names"] for pack in catalog["packs"]),
            1,
        )

    def test_queen_cleopatrot_is_idw_exclusive(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        self.assertIn("queen-cleopatrot", packs["idw-comics"]["names"])
        self.assertNotIn("queen-cleopatrot", packs["g4-mares"]["names"])
        self.assertEqual(
            sum("queen-cleopatrot" in pack["names"] for pack in catalog["packs"]),
            1,
        )

    def test_idw_comics_excludes_twilight_sporkle(self):
        catalog = branch_names.load_catalog()
        all_names = [name for pack in catalog["packs"] for name in pack["names"]]
        self.assertNotIn("twilight-sporkle", all_names)

    def test_idw_comics_has_no_cross_pack_slug_collisions_or_character_aliases(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        idw_names = set(packs["idw-comics"]["names"])
        for pack in catalog["packs"]:
            if pack["id"] == "idw-comics":
                continue
            self.assertFalse(
                idw_names.intersection(pack["names"]),
                f"IDW comics repeats a branch slug from {pack['id']}",
            )

        # These refer to characters already listed elsewhere or twice in IDW.
        for alias in ("kingpin", "dauntless", "cadance", "mirror-universe-cadance"):
            self.assertNotIn(alias, idw_names)
        self.assertIn("mr-kingpin", packs["g4-stallions"]["names"])
        self.assertIn("general-dauntless", idw_names)
        self.assertIn("princess-cadance", packs["g4-mares"]["names"])
        # Do not offer the alternate-universe Princess Trixie as a branch name.
        self.assertNotIn("princess-trixie", idw_names)

    def test_installer_builder_uses_canonical_catalog(self):
        from pathlib import Path
        import build_installer_app

        files = build_installer_app.source_files()
        self.assertEqual(
            files[Path("scripts/branch-name-packs.json")],
            branch_names.CATALOG_PATH,
        )
        self.assertIn(Path("assets/workbench/picker.js"), files)
        self.assertTrue(all(
            "Sweetiebot Installer.app" not in path.parts for path in files
        ))

    def test_convention_mascots_include_historic_bronycon_trio(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        names = packs["con-mascots"]["names"]

        for name in ("blank-canvas", "hoof-beatz", "mane-event"):
            self.assertIn(name, names)

    def test_convention_mascots_include_pone_voyage_trio(self):
        catalog = branch_names.load_catalog()
        packs = {pack["id"]: pack for pack in catalog["packs"]}
        mascots = packs["con-mascots"]
        for slug in ("clipper-ship", "treasure-trove", "sunkissed"):
            self.assertIn(slug, mascots["names"])
            self.assertNotIn("sources", mascots, "Convention mascot sources moved to Kefania")
            self.assertEqual(
                sum(slug in pack["names"] for pack in catalog["packs"]),
                1,
            )

    def test_imports_accept_single_pack_array_or_catalog_object(self):
        pack = {"id": "friends", "label": "Friends", "names": ["one", "two"]}
        self.assertEqual(
            branch_names.parse_imported_packs(json.dumps(pack))[0]["id"],
            "friends",
        )
        self.assertEqual(
            branch_names.parse_imported_packs(json.dumps([pack]))[0]["id"],
            "friends",
        )
        self.assertEqual(
            branch_names.parse_imported_packs(json.dumps({"packs": [pack]}))[0]["id"],
            "friends",
        )

    def test_runtime_settings_merge_packs_and_custom_names(self):
        settings = {
            "branchNameDisabledPacks": "g4-creatures",
            "branchCustomNames": "my-oc,second-oc",
            "branchNameImports": '[{"id":"friends","label":"Friends","names":["other-oc"]}]',
        }

        runtime = branch_names.resolve_runtime_settings(settings)

        self.assertIn("g4-creatures", runtime["branchNameDisabledPacks"])
        self.assertEqual(runtime["branchCustomNames"], ["my-oc", "second-oc"])
        self.assertIn(
            "friends",
            {pack["id"] for pack in runtime["branchNamePacks"]},
        )
        self.assertNotIn("branchNameImports", runtime)

    def test_explicit_enabled_pack_snapshot_keeps_new_packs_off(self):
        settings = {
            "branchNameDisabledPacks": "",
            "branchNameEnabledPacks": "g4-mares,g4-stallions",
            "branchCustomNames": "",
            "branchNameImports": "[]",
        }

        runtime = branch_names.resolve_runtime_settings(settings)

        self.assertNotIn("g4-mares", runtime["branchNameDisabledPacks"])
        self.assertNotIn("g4-stallions", runtime["branchNameDisabledPacks"])
        self.assertIn("g4-creatures", runtime["branchNameDisabledPacks"])
        self.assertNotIn("branchNameEnabledPacks", runtime)

    def test_rejects_conflicting_import_id(self):
        with self.assertRaisesRegex(ValueError, "conflicts with a built-in pack"):
            branch_names.merge_catalog(
                branch_names.load_catalog(),
                branch_names.parse_imported_packs(
                    '[{"id":"g4-mares","label":"Conflict","names":["other"]}]'
                ),
            )


if __name__ == "__main__":
    unittest.main()
