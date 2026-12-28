# DP3-Web 10-Map Featured DP2 Corpus Audit

- **Generated:** `2026-12-28T16:19:06.780Z`
- **DP2/DP3 Asset Source:** Mounted read-only (`pball`)
- **Maps Audited:** 10 / 10 (`pbcup`, `blitz`, `castle1`, `shazam33`, `midnight`, `midnight2`, `propaint1`, `pbcup_sassault`, `airtime`, `builtin_speedball`)
- **Overall Status:** **PASS** (10 PASS · 0 WARN · 0 FAIL)
- **Simulation Budget:** 64 Hz × 20s (1280 ticks, 8 bots/map) — max avg tick **0.101 ms/tick** (budget < 2.0 ms), **0 NaN/void faults**

## 1. Geometry, Lump 7 Lightmaps, Spawns & Open Doors

| Map | Source | Mode | Faces | Brushes | Lump 7 Lit | Spawns (T1/T2) | Raw/Settled Solid | Flags | Bases | Pickups | `func_door` |
| :--- | :--- | :--- | ---: | ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: |
| `pbcup` | bsp | `ctf` | 1302 | 213 | 1300/1302 (99.8%) | 7/7 | 0/0 | 2 | 2 | 58 | 0 |
| `blitz` | bsp | `center_ctf` | 3344 | 363 | 3344/3344 (100%) | 10/10 | 0/0 | 1 | 2 | 16 | 0 |
| `castle1` | bsp | `ctf` | 9173 | 1464 | 9045/9173 (98.6%) | 11/11 | 0/0 | 4 | 2 | 201 | 8 |
| `shazam33` | bsp | `ctf` | 3114 | 390 | 3114/3114 (100%) | 11/11 | 0/0 | 2 | 2 | 50 | 0 |
| `midnight` | bsp | `ctf` | 3960 | 535 | 3960/3960 (100%) | 33/32 | 0/0 | 4 | 2 | 110 | 0 |
| `midnight2` | bsp | `ctf` | 9499 | 1274 | 9258/9499 (97.5%) | 36/36 | 0/0 | 2 | 2 | 117 | 0 |
| `propaint1` | bsp | `ctf` | 6180 | 1056 | 6174/6180 (99.9%) | 9/9 | 0/0 | 4 | 2 | 120 | 4 |
| `pbcup_sassault` | bsp | `ctf` | 9118 | 1769 | 9082/9118 (99.6%) | 8/8 | 0/0 | 2 | 2 | 102 | 0 |
| `airtime` | bsp | `ctf` | 2345 | 356 | 2345/2345 (100%) | 8/8 | 0/0 | 2 | 2 | 48 | 0 |
| `builtin_speedball` | builtin | `ctf` | 190 | 33 | 0/190 (0%) | 5/5 | 0/0 | 2 | 2 | 15 | 0 |

## 2. PBR & Retail Texture Resolution Audit

| Map | `.mat` | Unique Tex | PBR Remastered | With Normals | With Height | Retail Resolved | Missing |
| :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pbcup` | yes | 25 | 18 (72%) | 16 | 16 | 25/25 (100%) | 0 |
| `blitz` | yes | 16 | 12 (75%) | 12 | 12 | 16/16 (100%) | 0 |
| `castle1` | yes | 17 | 13 (76.5%) | 10 | 8 | 17/17 (100%) | 0 |
| `shazam33` | yes | 24 | 19 (79.2%) | 18 | 16 | 24/24 (100%) | 0 |
| `midnight` | yes | 48 | 24 (50%) | 16 | 12 | 48/48 (100%) | 0 |
| `midnight2` | yes | 42 | 37 (88.1%) | 32 | 28 | 42/42 (100%) | 0 |
| `propaint1` | yes | 30 | 24 (80%) | 19 | 18 | 30/30 (100%) | 0 |
| `pbcup_sassault` | yes | 23 | 16 (69.6%) | 13 | 12 | 23/23 (100%) | 0 |
| `airtime` | — | 14 | 6 (42.9%) | 3 | 0 | 14/14 (100%) | 0 |
| `builtin_speedball` | — | 8 | 0 (0%) | 0 | 0 | 8/8 (100%) | 0 |

_Zero unresolved retail/PBR textures across all 10 audited maps!_

## 3. `BspNavGraph` Connectivity & Flag Pathing

| Map | Build (ms) | Nodes | Directed Edges | Components | Main Comp % | Spawns in Main | Goal | T1 -> Goal | T2 -> Goal |
| :--- | ---: | ---: | ---: | ---: | ---: | :---: | :--- | :---: | :---: |
| `pbcup` | 25.5 | 333 | 2418 | 1 | 100% | 14/14 | `enemy_flag` | PASS (34wp) | PASS (30wp) |
| `blitz` | 10.8 | 284 | 1698 | 1 | 100% | 20/20 | `center_flag` | PASS (11wp) | PASS (10wp) |
| `castle1` | 50.8 | 1271 | 8799 | 1 | 100% | 22/22 | `enemy_flag` | PASS (146wp) | PASS (148wp) |
| `shazam33` | 21.1 | 1042 | 8462 | 1 | 100% | 22/22 | `enemy_flag` | PASS (4wp) | PASS (53wp) |
| `midnight` | 30.3 | 615 | 4219 | 1 | 100% | 65/65 | `enemy_flag` | PASS (38wp) | PASS (36wp) |
| `midnight2` | 63.7 | 739 | 5665 | 1 | 100% | 72/72 | `enemy_flag` | PASS (46wp) | PASS (55wp) |
| `propaint1` | 35 | 1316 | 10599 | 1 | 100% | 18/18 | `enemy_flag` | PASS (65wp) | PASS (64wp) |
| `pbcup_sassault` | 60.7 | 1094 | 8481 | 1 | 100% | 16/16 | `enemy_flag` | PASS (40wp) | PASS (49wp) |
| `airtime` | 36.3 | 907 | 7446 | 1 | 100% | 16/16 | `enemy_flag` | PASS (41wp) | PASS (40wp) |
| `builtin_speedball` | 8.8 | 713 | 5969 | 1 | 100% | 10/10 | `enemy_flag` | PASS (27wp) | PASS (28wp) |

## 4. 64 Hz 8-Bot CTF Soak (20s = 1280 Ticks/Map)

| Map | Mode | Avg ms/tick | p99 ms | Splats | Kills | Captures | Score | Moved Bots | NaN / Void | Status |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | :---: |
| `pbcup` | `ctf` | 0.071 | 0.373 | 374 | 19 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `blitz` | `ctf` | 0.052 | 0.134 | 516 | 28 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `castle1` | `ctf` | 0.052 | 0.281 | 151 | 6 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `shazam33` | `ctf` | 0.039 | 0.168 | 105 | 7 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `midnight` | `ctf` | 0.056 | 0.161 | 127 | 1 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `midnight2` | `ctf` | 0.098 | 0.248 | 163 | 8 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `propaint1` | `ctf` | 0.035 | 0.135 | 183 | 5 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `pbcup_sassault` | `ctf` | 0.101 | 0.226 | 62 | 6 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `airtime` | `ctf` | 0.038 | 0.186 | 266 | 14 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |
| `builtin_speedball` | `ctf` | 0.017 | 0.044 | 436 | 32 | 0 | 0–0 | 8/8 | 0/0 | **PASS** |

## 5. Actionable Round 6 Fix List

- All 10 featured maps passed geometry, texture, nav connectivity, and 64 Hz 8-bot soak checks with zero anomalies!

## 6. Machine-Readable JSON Summary

```json
{
  "version": 1,
  "generatedAt": "2026-12-28T16:19:06.780Z",
  "pballMounted": true,
  "pballDir": "pball",
  "overallStatus": "PASS",
  "passCount": 10,
  "warnCount": 0,
  "failCount": 0,
  "maxAvgTickMs": 0.101,
  "totalNanOrVoid": 0,
  "maps": [
    {
      "name": "pbcup",
      "title": "Arctic Paint — PBCUP Tourney Edition — Fryth",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "purple",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 1302,
        "brushes": 213,
        "litFaceCount": 1300,
        "litPct": 99.8,
        "flags": 2,
        "bases": 2,
        "pickups": 58,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 14,
        "team1": 7,
        "team2": 7,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 25,
        "pbrRemasteredCount": 18,
        "pbrWithNormalsCount": 16,
        "pbrWithHeightCount": 16,
        "retailResolvedCount": 25,
        "pbrPct": 72,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 25.5,
        "nodes": 333,
        "edges": 2418,
        "components": 1,
        "mainComponentNodes": 333,
        "mainComponentPct": 100,
        "spawnsInMainComp": 14,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 34,
          "sameComponent": true,
          "endDist": 5.2
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 30,
          "sameComponent": true,
          "endDist": 5.2
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 90.8,
        "avgMsPerTick": 0.071,
        "p99TickMs": 0.373,
        "splats": 374,
        "kills": 19,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "blitz",
      "title": "Blitz - Aligned and Polished.",
      "source": "bsp",
      "gamemodeHint": "center_ctf",
      "teamColors": {
        "1": "red",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 3344,
        "brushes": 363,
        "litFaceCount": 3344,
        "litPct": 100,
        "flags": 1,
        "bases": 2,
        "pickups": 16,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 20,
        "team1": 10,
        "team2": 10,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 16,
        "pbrRemasteredCount": 12,
        "pbrWithNormalsCount": 12,
        "pbrWithHeightCount": 12,
        "retailResolvedCount": 16,
        "pbrPct": 75,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 10.8,
        "nodes": 284,
        "edges": 1698,
        "components": 1,
        "mainComponentNodes": 284,
        "mainComponentPct": 100,
        "spawnsInMainComp": 20,
        "goalKind": "center_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 11,
          "sameComponent": true,
          "endDist": 1.3
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 10,
          "sameComponent": true,
          "endDist": 1.3
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 67.1,
        "avgMsPerTick": 0.052,
        "p99TickMs": 0.134,
        "splats": 516,
        "kills": 28,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "castle1",
      "title": "CastleMania - TiGeR",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "red",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 9173,
        "brushes": 1464,
        "litFaceCount": 9045,
        "litPct": 98.6,
        "flags": 4,
        "bases": 2,
        "pickups": 201,
        "funcDoorCount": 8,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 22,
        "team1": 11,
        "team2": 11,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 17,
        "pbrRemasteredCount": 13,
        "pbrWithNormalsCount": 10,
        "pbrWithHeightCount": 8,
        "retailResolvedCount": 17,
        "pbrPct": 76.5,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 50.8,
        "nodes": 1271,
        "edges": 8799,
        "components": 1,
        "mainComponentNodes": 1271,
        "mainComponentPct": 100,
        "spawnsInMainComp": 22,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 146,
          "sameComponent": true,
          "endDist": 1.3
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 148,
          "sameComponent": true,
          "endDist": 1.3
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 67.1,
        "avgMsPerTick": 0.052,
        "p99TickMs": 0.281,
        "splats": 151,
        "kills": 6,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "shazam33",
      "title": "Shazam Remake - By: rez",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "red",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 3114,
        "brushes": 390,
        "litFaceCount": 3114,
        "litPct": 100,
        "flags": 2,
        "bases": 2,
        "pickups": 50,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 22,
        "team1": 11,
        "team2": 11,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 24,
        "pbrRemasteredCount": 19,
        "pbrWithNormalsCount": 18,
        "pbrWithHeightCount": 16,
        "retailResolvedCount": 24,
        "pbrPct": 79.2,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 21.1,
        "nodes": 1042,
        "edges": 8462,
        "components": 1,
        "mainComponentNodes": 1042,
        "mainComponentPct": 100,
        "spawnsInMainComp": 22,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 4,
          "sameComponent": true,
          "endDist": 5.2
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 53,
          "sameComponent": true,
          "endDist": 5.2
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 49.7,
        "avgMsPerTick": 0.039,
        "p99TickMs": 0.168,
        "splats": 105,
        "kills": 7,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "midnight",
      "title": "Midnight Paint — — By jitspoe",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "purple",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 3960,
        "brushes": 535,
        "litFaceCount": 3960,
        "litPct": 100,
        "flags": 4,
        "bases": 2,
        "pickups": 110,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 65,
        "team1": 33,
        "team2": 32,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 48,
        "pbrRemasteredCount": 24,
        "pbrWithNormalsCount": 16,
        "pbrWithHeightCount": 12,
        "retailResolvedCount": 48,
        "pbrPct": 50,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 30.3,
        "nodes": 615,
        "edges": 4219,
        "components": 1,
        "mainComponentNodes": 615,
        "mainComponentPct": 100,
        "spawnsInMainComp": 65,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 38,
          "sameComponent": true,
          "endDist": 6.5
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 36,
          "sameComponent": true,
          "endDist": 2
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 71.5,
        "avgMsPerTick": 0.056,
        "p99TickMs": 0.161,
        "splats": 127,
        "kills": 1,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "midnight2",
      "title": "Midnight - The Inversion — — By jitspoe",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "purple",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 9499,
        "brushes": 1274,
        "litFaceCount": 9258,
        "litPct": 97.5,
        "flags": 2,
        "bases": 2,
        "pickups": 117,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 72,
        "team1": 36,
        "team2": 36,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 42,
        "pbrRemasteredCount": 37,
        "pbrWithNormalsCount": 32,
        "pbrWithHeightCount": 28,
        "retailResolvedCount": 42,
        "pbrPct": 88.1,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 63.7,
        "nodes": 739,
        "edges": 5665,
        "components": 1,
        "mainComponentNodes": 739,
        "mainComponentPct": 100,
        "spawnsInMainComp": 72,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 46,
          "sameComponent": true,
          "endDist": 3.9
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 55,
          "sameComponent": true,
          "endDist": 3.9
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 125.7,
        "avgMsPerTick": 0.098,
        "p99TickMs": 0.248,
        "splats": 163,
        "kills": 8,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "propaint1",
      "title": "Pro Paint - Tournament — By Crash",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "red",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 6180,
        "brushes": 1056,
        "litFaceCount": 6174,
        "litPct": 99.9,
        "flags": 4,
        "bases": 2,
        "pickups": 120,
        "funcDoorCount": 4,
        "teleportCount": 0,
        "jumpPadCount": 4
      },
      "spawns": {
        "total": 18,
        "team1": 9,
        "team2": 9,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 30,
        "pbrRemasteredCount": 24,
        "pbrWithNormalsCount": 19,
        "pbrWithHeightCount": 18,
        "retailResolvedCount": 30,
        "pbrPct": 80,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 35,
        "nodes": 1316,
        "edges": 10599,
        "components": 1,
        "mainComponentNodes": 1316,
        "mainComponentPct": 100,
        "spawnsInMainComp": 18,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 65,
          "sameComponent": true,
          "endDist": 10.4
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 64,
          "sameComponent": true,
          "endDist": 10.4
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 44.5,
        "avgMsPerTick": 0.035,
        "p99TickMs": 0.135,
        "splats": 183,
        "kills": 5,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "pbcup_sassault",
      "title": "The Birth of Tragedy — — By DirtyTaco",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "blue",
        "2": "red"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 9118,
        "brushes": 1769,
        "litFaceCount": 9082,
        "litPct": 99.6,
        "flags": 2,
        "bases": 2,
        "pickups": 102,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 16,
        "team1": 8,
        "team2": 8,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 23,
        "pbrRemasteredCount": 16,
        "pbrWithNormalsCount": 13,
        "pbrWithHeightCount": 12,
        "retailResolvedCount": 23,
        "pbrPct": 69.6,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": true,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 60.7,
        "nodes": 1094,
        "edges": 8481,
        "components": 1,
        "mainComponentNodes": 1094,
        "mainComponentPct": 100,
        "spawnsInMainComp": 16,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 40,
          "sameComponent": true,
          "endDist": 6.5
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 49,
          "sameComponent": true,
          "endDist": 6.5
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 129.2,
        "avgMsPerTick": 0.101,
        "p99TickMs": 0.226,
        "splats": 62,
        "kills": 6,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "airtime",
      "title": "Air Time — Departue Time 4:20 — By S8N — Edited by Toolwut",
      "source": "bsp",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "red",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 2345,
        "brushes": 356,
        "litFaceCount": 2345,
        "litPct": 100,
        "flags": 2,
        "bases": 2,
        "pickups": 48,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 16,
        "team1": 8,
        "team2": 8,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 14,
        "pbrRemasteredCount": 6,
        "pbrWithNormalsCount": 3,
        "pbrWithHeightCount": 0,
        "retailResolvedCount": 14,
        "pbrPct": 42.9,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": false,
        "mode": "pball"
      },
      "nav": {
        "buildMs": 36.3,
        "nodes": 907,
        "edges": 7446,
        "components": 1,
        "mainComponentNodes": 907,
        "mainComponentPct": 100,
        "spawnsInMainComp": 16,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 41,
          "sameComponent": true,
          "endDist": 6.5
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 40,
          "sameComponent": true,
          "endDist": 6.5
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 48.8,
        "avgMsPerTick": 0.038,
        "p99TickMs": 0.186,
        "splats": 266,
        "kills": 14,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    },
    {
      "name": "builtin_speedball",
      "title": "eR33t Cup Arena (Clean-Room Speedball)",
      "source": "builtin",
      "gamemodeHint": "ctf",
      "teamColors": {
        "1": "purple",
        "2": "blue"
      },
      "status": "PASS",
      "warnings": [],
      "failures": [],
      "geometry": {
        "faces": 190,
        "brushes": 33,
        "litFaceCount": 0,
        "litPct": 0,
        "flags": 2,
        "bases": 2,
        "pickups": 15,
        "funcDoorCount": 0,
        "teleportCount": 0,
        "jumpPadCount": 0
      },
      "spawns": {
        "total": 10,
        "team1": 5,
        "team2": 5,
        "rawStartSolid": 0,
        "settledStartSolid": 0,
        "solidSpawnDetails": []
      },
      "textures": {
        "uniqueCount": 8,
        "pbrRemasteredCount": 0,
        "pbrWithNormalsCount": 0,
        "pbrWithHeightCount": 0,
        "retailResolvedCount": 8,
        "pbrPct": 0,
        "resolvedPct": 100,
        "missingTextures": [],
        "hasMapMat": false,
        "mode": "procedural"
      },
      "nav": {
        "buildMs": 8.8,
        "nodes": 713,
        "edges": 5969,
        "components": 1,
        "mainComponentNodes": 713,
        "mainComponentPct": 100,
        "spawnsInMainComp": 10,
        "goalKind": "enemy_flag",
        "t1ToFlag": {
          "reachable": true,
          "waypoints": 27,
          "sameComponent": true,
          "endDist": 40
        },
        "t2ToFlag": {
          "reachable": true,
          "waypoints": 28,
          "sameComponent": true,
          "endDist": 1.3
        }
      },
      "soak": {
        "mode": "ctf",
        "ticks": 1280,
        "simSeconds": 20,
        "elapsedMs": 21.6,
        "avgMsPerTick": 0.017,
        "p99TickMs": 0.044,
        "splats": 436,
        "kills": 32,
        "captures": 0,
        "scores": [
          0,
          0
        ],
        "botsMovedOutOfSpawn": 8,
        "nanCount": 0,
        "voidFalls": 0
      }
    }
  ],
  "actionItems": []
}
```
