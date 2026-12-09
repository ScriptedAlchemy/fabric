# Fabric peer-link phase 0

The [phase 0 follow-up](peer-link-phase-zero-followup-2026-12-08.md) records the frame-class retest, exporter polling comparison and scriptc trial.

**Stop with response bodies authenticated.** The warm single-request 4 KiB target was 30 µs. The 1 MiB target was 300 µs.

| Requester | Exporter | 4 KiB median, p95, p99 in µs | 1 MiB median, p95, p99 in µs |
| --- | --- | ---: | ---: |
| Acer | GX10 | 10.86 / 15.39 / 19.90 | 693.18 / 1464.50 / 1998.98 |
| GX10 | Acer | 12.22 / 15.25 / 18.06 | 558.32 / 988.58 / 1783.95 |

These are measured host API intervals with body tags and requester spin. The times exclude TLS admission and guest execution. The [JSON record](peer-link-phase-zero-2026-12-08.json) has the full phase timings, host loads and cleanup observations.

## Every completed arm

Latencies are measured host API microseconds. Each cell gives the median, p95 and p99. The load columns give each host's one-minute load average before and after the timed batch. The JSON record also gives five- and fifteen-minute load averages. Across the matrix, the observed one-minute load ranged from 12.60 to 25.49 on the Acer and 0.60 to 2.38 on the GX10.

Native and echo rows exclude guest execution and session admission. Echo also excludes the filesystem. Installed rows use the repo29 data path with exporter-local membership. They exclude the extra seed round trip a fleet member can make.

| Run | Requester | Path | Payload | Pacing | In flight | Body tag | Spin | Median / p95 / p99 µs | Requester load | Exporter load |
| ---: | --- | --- | --- | --- | ---: | --- | --- | ---: | --- | --- |
| 1 | Acer | Native | 4 KiB | Warm | 1 | On | On | 10.86 / 15.39 / 19.90 | 17.10 to 17.10 | 1.43 to 1.43 |
| 2 | Acer | Installed | 4 KiB | Warm | 1 | Fixed | Fixed | 586.16 / 2071.46 / 2989.57 | 17.10 to 20.52 | 1.43 to 1.48 |
| 3 | Acer | Native | 4 KiB | Warm | 1 | Off | Off | 22.37 / 54.46 / 482.37 | 20.52 to 20.52 | 1.48 to 1.48 |
| 4 | Acer | Installed | 4 KiB | Warm | 1 | Fixed | Fixed | 354.35 / 1811.78 / 2982.29 | 20.52 to 20.00 | 1.44 to 1.40 |
| 5 | Acer | Native | 4 KiB | Warm | 1 | On | Off | 21.86 / 35.14 / 112.35 | 20.00 to 20.00 | 1.40 to 1.40 |
| 6 | Acer | Native | 4 KiB | Warm | 1 | Off | On | 9.30 / 13.54 / 18.74 | 20.00 to 20.00 | 1.40 to 1.40 |
| 7 | Acer | Echo | 4 KiB | Warm | 1 | Off | On | 8.74 / 12.06 / 15.44 | 20.00 to 20.00 | 1.40 to 1.40 |
| 8 | Acer | Native | 4 KiB | Warm | 4 | On | On | 16.70 / 32.90 / 55.34 | 20.00 to 20.00 | 1.40 to 1.40 |
| 9 | Acer | Installed | 4 KiB | Warm | 4 | Fixed | Fixed | 635.41 / 2169.46 / 3624.85 | 20.00 to 20.16 | 1.40 to 1.45 |
| 10 | Acer | Native | 4 KiB | Warm | 4 | Off | Off | 20.91 / 35.86 / 84.03 | 20.16 to 20.16 | 1.45 to 1.45 |
| 11 | Acer | Installed | 4 KiB | Warm | 4 | Fixed | Fixed | 755.95 / 2117.43 / 3749.42 | 20.16 to 20.07 | 1.45 to 1.45 |
| 12 | Acer | Native | 4 KiB | Warm | 4 | On | Off | 29.62 / 87.49 / 350.40 | 20.07 to 20.07 | 1.45 to 1.45 |
| 13 | Acer | Native | 4 KiB | Warm | 4 | Off | On | 14.98 / 28.08 / 39.07 | 20.07 to 20.07 | 1.45 to 1.45 |
| 14 | Acer | Echo | 4 KiB | Warm | 4 | Off | On | 14.96 / 33.62 / 56.91 | 20.07 to 20.07 | 1.45 to 1.45 |
| 15 | Acer | Native | 4 KiB | 1 ms | 1 | On | On | 328.16 / 1247.39 / 2264.54 | 20.07 to 19.04 | 1.33 to 1.11 |
| 16 | Acer | Installed | 4 KiB | 1 ms | 1 | Fixed | Fixed | 1099.14 / 2796.08 / 3862.48 | 19.04 to 23.13 | 1.10 to 0.85 |
| 17 | Acer | Native | 4 KiB | 1 ms | 1 | Off | Off | 307.26 / 1275.28 / 2303.22 | 22.96 to 23.22 | 0.85 to 0.60 |
| 18 | Acer | Installed | 4 KiB | 1 ms | 1 | Fixed | Fixed | 951.70 / 2483.87 / 3635.70 | 23.22 to 23.56 | 0.60 to 0.72 |
| 19 | Acer | Native | 4 KiB | 1 ms | 1 | On | Off | 206.72 / 1037.58 / 1529.90 | 23.56 to 21.10 | 0.72 to 0.77 |
| 20 | Acer | Native | 4 KiB | 1 ms | 1 | Off | On | 202.14 / 1002.50 / 1311.15 | 20.53 to 19.00 | 0.77 to 0.97 |
| 21 | Acer | Echo | 4 KiB | 1 ms | 1 | Off | On | 215.54 / 1015.87 / 1219.17 | 19.00 to 17.70 | 0.97 to 0.89 |
| 22 | Acer | Native | 4 KiB | 1 ms | 4 | On | On | 265.50 / 1093.81 / 1866.30 | 17.70 to 17.80 | 0.82 to 0.82 |
| 23 | Acer | Installed | 4 KiB | 1 ms | 4 | Fixed | Fixed | 830.56 / 2597.55 / 3418.83 | 17.80 to 17.74 | 0.76 to 0.86 |
| 24 | Acer | Native | 4 KiB | 1 ms | 4 | Off | Off | 267.33 / 1217.98 / 2237.65 | 17.74 to 17.92 | 0.86 to 0.79 |
| 25 | Acer | Installed | 4 KiB | 1 ms | 4 | Fixed | Fixed | 993.49 / 2605.18 / 3584.45 | 17.92 to 17.93 | 0.79 to 0.80 |
| 26 | Acer | Native | 4 KiB | 1 ms | 4 | On | Off | 208.77 / 1108.24 / 1893.57 | 18.73 to 18.73 | 0.80 to 0.82 |
| 27 | Acer | Native | 4 KiB | 1 ms | 4 | Off | On | 209.54 / 1082.08 / 1856.74 | 18.73 to 19.16 | 0.82 to 0.83 |
| 28 | Acer | Echo | 4 KiB | 1 ms | 4 | Off | On | 247.97 / 1189.17 / 2213.76 | 19.16 to 19.14 | 0.83 to 0.85 |
| 29 | Acer | Native | 1 MiB | Warm | 1 | On | On | 693.18 / 1464.50 / 1998.98 | 19.14 to 21.35 | 0.85 to 1.27 |
| 30 | Acer | Installed | 1 MiB | Warm | 1 | Fixed | Fixed | 1774.26 / 3821.55 / 6107.89 | 21.35 to 22.52 | 1.27 to 1.36 |
| 31 | Acer | Native | 1 MiB | Warm | 1 | Off | Off | 192.51 / 738.99 / 1473.38 | 22.52 to 22.52 | 1.36 to 1.41 |
| 32 | Acer | Installed | 1 MiB | Warm | 1 | Fixed | Fixed | 1672.43 / 3861.49 / 6790.34 | 22.56 to 23.01 | 1.41 to 1.50 |
| 33 | Acer | Native | 1 MiB | Warm | 1 | On | Off | 680.35 / 1518.50 / 2143.71 | 23.01 to 25.09 | 1.50 to 1.51 |
| 34 | Acer | Native | 1 MiB | Warm | 1 | Off | On | 191.81 / 626.90 / 1252.11 | 25.49 to 25.49 | 1.51 to 1.47 |
| 35 | Acer | Echo | 1 MiB | Warm | 1 | Off | On | 163.86 / 451.62 / 1034.66 | 25.49 to 25.37 | 1.47 to 1.47 |
| 36 | Acer | Native | 1 MiB | Warm | 4 | On | On | 1484.99 / 2370.50 / 3549.74 | 25.37 to 25.37 | 1.47 to 1.51 |
| 37 | Acer | Installed | 1 MiB | Warm | 4 | Fixed | Fixed | 2315.97 / 5418.98 / 9915.07 | 25.02 to 24.45 | 1.51 to 1.91 |
| 38 | Acer | Native | 1 MiB | Warm | 4 | Off | Off | 318.46 / 827.82 / 1514.18 | 24.45 to 24.02 | 1.91 to 1.91 |
| 39 | Acer | Installed | 1 MiB | Warm | 4 | Fixed | Fixed | 2268.18 / 5467.65 / 10374.48 | 24.02 to 24.02 | 1.91 to 2.08 |
| 40 | Acer | Native | 1 MiB | Warm | 4 | On | Off | 1256.13 / 2109.20 / 2530.24 | 24.34 to 24.34 | 2.08 to 2.08 |
| 41 | Acer | Native | 1 MiB | Warm | 4 | Off | On | 309.82 / 454.74 / 1141.46 | 24.34 to 24.31 | 2.08 to 2.08 |
| 42 | Acer | Echo | 1 MiB | Warm | 4 | Off | On | 281.07 / 382.91 / 638.74 | 24.31 to 24.31 | 2.08 to 2.08 |
| 43 | Acer | Native | 1 MiB | 1 ms | 1 | On | On | 757.73 / 1691.44 / 1912.91 | 24.31 to 21.87 | 1.99 to 1.84 |
| 44 | Acer | Installed | 1 MiB | 1 ms | 1 | Fixed | Fixed | 1956.75 / 3750.27 / 5627.17 | 21.97 to 20.16 | 1.86 to 2.01 |
| 45 | Acer | Native | 1 MiB | 1 ms | 1 | Off | Off | 396.94 / 1342.27 / 1922.56 | 20.16 to 19.17 | 1.93 to 1.81 |
| 46 | Acer | Installed | 1 MiB | 1 ms | 1 | Fixed | Fixed | 1841.87 / 3619.01 / 5218.05 | 18.60 to 16.12 | 2.38 to 2.37 |
| 47 | Acer | Native | 1 MiB | 1 ms | 1 | On | Off | 764.51 / 1762.75 / 2647.55 | 15.55 to 14.89 | 2.37 to 1.90 |
| 48 | Acer | Native | 1 MiB | 1 ms | 1 | Off | On | 431.95 / 1362.43 / 1944.50 | 14.89 to 13.69 | 1.90 to 1.72 |
| 49 | Acer | Echo | 1 MiB | 1 ms | 1 | Off | On | 371.55 / 1145.92 / 1864.90 | 13.69 to 13.00 | 1.72 to 1.94 |
| 50 | Acer | Native | 1 MiB | 1 ms | 4 | On | On | 1375.20 / 2378.19 / 3204.24 | 13.00 to 12.60 | 1.94 to 1.88 |
| 51 | Acer | Installed | 1 MiB | 1 ms | 4 | Fixed | Fixed | 2238.96 / 4741.98 / 8082.83 | 12.60 to 14.29 | 1.88 to 1.90 |
| 52 | Acer | Native | 1 MiB | 1 ms | 4 | Off | Off | 521.76 / 1446.40 / 1780.10 | 14.43 to 14.43 | 1.90 to 1.82 |
| 53 | Acer | Installed | 1 MiB | 1 ms | 4 | Fixed | Fixed | 2344.37 / 5240.11 / 10488.66 | 14.56 to 15.76 | 1.82 to 2.07 |
| 54 | Acer | Native | 1 MiB | 1 ms | 4 | On | Off | 1434.96 / 2532.54 / 3570.99 | 15.76 to 15.54 | 1.99 to 1.83 |
| 55 | Acer | Native | 1 MiB | 1 ms | 4 | Off | On | 581.65 / 1510.34 / 1895.62 | 15.82 to 15.91 | 1.83 to 1.76 |
| 56 | Acer | Echo | 1 MiB | 1 ms | 4 | Off | On | 499.76 / 1321.62 / 1777.36 | 15.91 to 17.68 | 1.76 to 1.70 |
| 57 | GX10 | Native | 4 KiB | Warm | 1 | On | On | 12.22 / 15.25 / 18.06 | 1.70 to 1.70 | 17.68 to 17.68 |
| 58 | GX10 | Installed | 4 KiB | Warm | 1 | Fixed | Fixed | 404.90 / 1492.88 / 2562.53 | 1.70 to 1.74 | 17.68 to 17.63 |
| 59 | GX10 | Native | 4 KiB | Warm | 1 | Off | Off | 20.83 / 26.06 / 31.09 | 1.74 to 1.74 | 17.63 to 17.63 |
| 60 | GX10 | Installed | 4 KiB | Warm | 1 | Fixed | Fixed | 387.42 / 1495.86 / 2278.99 | 1.74 to 1.68 | 17.63 to 17.66 |
| 61 | GX10 | Native | 4 KiB | Warm | 1 | On | Off | 21.07 / 23.76 / 25.73 | 1.68 to 1.68 | 17.66 to 17.66 |
| 62 | GX10 | Native | 4 KiB | Warm | 1 | Off | On | 10.26 / 14.11 / 16.30 | 1.68 to 1.68 | 17.66 to 17.66 |
| 63 | GX10 | Echo | 4 KiB | Warm | 1 | Off | On | 8.74 / 10.24 / 12.00 | 1.68 to 1.68 | 17.66 to 17.66 |
| 64 | GX10 | Native | 4 KiB | Warm | 4 | On | On | 23.30 / 36.94 / 40.29 | 1.68 to 1.68 | 17.66 to 17.66 |
| 65 | GX10 | Installed | 4 KiB | Warm | 4 | Fixed | Fixed | 570.74 / 1431.14 / 2097.65 | 1.68 to 1.68 | 19.13 to 19.13 |
| 66 | GX10 | Native | 4 KiB | Warm | 4 | Off | Off | 28.38 / 52.69 / 90.29 | 1.71 to 1.71 | 19.13 to 19.13 |
| 67 | GX10 | Installed | 4 KiB | Warm | 4 | Fixed | Fixed | 527.89 / 1147.59 / 2062.02 | 1.71 to 1.71 | 19.13 to 19.13 |
| 68 | GX10 | Native | 4 KiB | Warm | 4 | On | Off | 25.50 / 31.89 / 35.78 | 1.71 to 1.71 | 19.13 to 19.13 |
| 69 | GX10 | Native | 4 KiB | Warm | 4 | Off | On | 17.98 / 29.95 / 33.60 | 1.71 to 1.71 | 19.13 to 19.13 |
| 70 | GX10 | Echo | 4 KiB | Warm | 4 | Off | On | 18.02 / 34.48 / 47.46 | 1.71 to 1.71 | 19.13 to 18.32 |
| 71 | GX10 | Native | 4 KiB | 1 ms | 1 | On | On | 170.88 / 740.45 / 1283.11 | 1.71 to 1.55 | 18.32 to 16.68 |
| 72 | GX10 | Installed | 4 KiB | 1 ms | 1 | Fixed | Fixed | 590.38 / 1672.61 / 2549.71 | 1.55 to 1.44 | 16.68 to 15.48 |
| 73 | GX10 | Native | 4 KiB | 1 ms | 1 | Off | Off | 114.82 / 808.93 / 1199.59 | 1.44 to 1.50 | 14.88 to 16.25 |
| 74 | GX10 | Installed | 4 KiB | 1 ms | 1 | Fixed | Fixed | 576.62 / 1827.73 / 3061.23 | 1.50 to 1.57 | 15.67 to 16.10 |
| 75 | GX10 | Native | 4 KiB | 1 ms | 1 | On | Off | 225.44 / 885.26 / 1513.97 | 1.57 to 1.59 | 17.94 to 17.68 |
| 76 | GX10 | Native | 4 KiB | 1 ms | 1 | Off | On | 180.58 / 817.71 / 1910.27 | 1.59 to 1.46 | 17.63 to 16.77 |
| 77 | GX10 | Echo | 4 KiB | 1 ms | 1 | Off | On | 210.30 / 953.54 / 2029.81 | 1.46 to 1.72 | 18.55 to 17.43 |
| 78 | GX10 | Native | 4 KiB | 1 ms | 4 | On | On | 209.49 / 914.19 / 1714.18 | 1.72 to 1.66 | 17.43 to 17.43 |
| 79 | GX10 | Installed | 4 KiB | 1 ms | 4 | Fixed | Fixed | 840.96 / 2686.59 / 4135.33 | 1.66 to 1.69 | 17.55 to 18.39 |
| 80 | GX10 | Native | 4 KiB | 1 ms | 4 | Off | Off | 260.19 / 1152.43 / 2672.39 | 1.69 to 1.72 | 18.39 to 17.64 |
| 81 | GX10 | Installed | 4 KiB | 1 ms | 4 | Fixed | Fixed | 777.25 / 2591.91 / 3964.82 | 1.72 to 1.61 | 17.64 to 17.43 |
| 82 | GX10 | Native | 4 KiB | 1 ms | 4 | On | Off | 232.96 / 1065.76 / 2326.50 | 1.61 to 1.61 | 17.43 to 16.67 |
| 83 | GX10 | Native | 4 KiB | 1 ms | 4 | Off | On | 166.54 / 946.80 / 2072.10 | 1.61 to 1.56 | 16.67 to 16.14 |
| 84 | GX10 | Echo | 4 KiB | 1 ms | 4 | Off | On | 146.18 / 1048.50 / 2472.66 | 1.56 to 1.59 | 16.14 to 16.14 |
| 85 | GX10 | Native | 1 MiB | Warm | 1 | On | On | 558.32 / 988.58 / 1783.95 | 1.59 to 1.63 | 16.14 to 16.51 |
| 86 | GX10 | Installed | 1 MiB | Warm | 1 | Fixed | Fixed | 1542.48 / 4012.34 / 6531.12 | 1.58 to 1.57 | 16.51 to 17.28 |
| 87 | GX10 | Native | 1 MiB | Warm | 1 | Off | Off | 145.74 / 169.17 / 281.17 | 1.57 to 1.57 | 17.28 to 17.28 |
| 88 | GX10 | Installed | 1 MiB | Warm | 1 | Fixed | Fixed | 1495.76 / 3790.69 / 6739.77 | 1.57 to 1.77 | 16.78 to 18.49 |
| 89 | GX10 | Native | 1 MiB | Warm | 1 | On | Off | 486.67 / 970.16 / 1721.49 | 1.77 to 1.95 | 18.49 to 18.37 |
| 90 | GX10 | Native | 1 MiB | Warm | 1 | Off | On | 163.04 / 179.84 / 291.01 | 1.95 to 2.03 | 18.37 to 18.37 |
| 91 | GX10 | Echo | 1 MiB | Warm | 1 | Off | On | 141.87 / 177.41 / 443.36 | 2.03 to 2.03 | 18.37 to 18.37 |
| 92 | GX10 | Native | 1 MiB | Warm | 4 | On | On | 1247.33 / 1784.10 / 2571.35 | 2.03 to 2.03 | 18.37 to 18.10 |
| 93 | GX10 | Installed | 1 MiB | Warm | 4 | Fixed | Fixed | 2083.68 / 5392.77 / 9432.44 | 2.03 to 2.11 | 18.10 to 19.55 |
| 94 | GX10 | Native | 1 MiB | Warm | 4 | Off | Off | 299.60 / 381.90 / 530.35 | 2.10 to 2.10 | 19.55 to 19.55 |
| 95 | GX10 | Installed | 1 MiB | Warm | 4 | Fixed | Fixed | 2049.20 / 5094.96 / 10067.58 | 2.10 to 2.01 | 19.55 to 19.32 |
| 96 | GX10 | Native | 1 MiB | Warm | 4 | On | Off | 1161.42 / 1769.89 / 2275.17 | 2.09 to 2.09 | 19.32 to 19.14 |
| 97 | GX10 | Native | 1 MiB | Warm | 4 | Off | On | 335.79 / 625.38 / 1232.31 | 2.09 to 2.09 | 19.14 to 19.14 |
| 98 | GX10 | Echo | 1 MiB | Warm | 4 | Off | On | 283.63 / 683.02 / 1149.70 | 2.08 to 2.08 | 19.14 to 19.14 |
| 99 | GX10 | Native | 1 MiB | 1 ms | 1 | On | On | 755.97 / 1382.66 / 1891.46 | 2.08 to 1.98 | 19.04 to 19.36 |
| 100 | GX10 | Installed | 1 MiB | 1 ms | 1 | Fixed | Fixed | 1727.76 / 3156.16 / 5127.06 | 2.07 to 1.91 | 19.33 to 18.90 |
| 101 | GX10 | Native | 1 MiB | 1 ms | 1 | Off | Off | 315.71 / 535.28 / 929.78 | 1.91 to 1.87 | 18.90 to 18.01 |
| 102 | GX10 | Installed | 1 MiB | 1 ms | 1 | Fixed | Fixed | 1672.90 / 3151.14 / 5484.79 | 1.87 to 2.03 | 17.53 to 17.51 |
| 103 | GX10 | Native | 1 MiB | 1 ms | 1 | On | Off | 657.89 / 1021.78 / 1763.63 | 2.03 to 1.94 | 17.51 to 19.91 |
| 104 | GX10 | Native | 1 MiB | 1 ms | 1 | Off | On | 445.28 / 1157.55 / 1977.68 | 1.94 to 1.96 | 19.35 to 24.35 |
| 105 | GX10 | Echo | 1 MiB | 1 ms | 1 | Off | On | 337.94 / 1018.82 / 1812.10 | 1.96 to 1.90 | 24.35 to 23.17 |
| 106 | GX10 | Native | 1 MiB | 1 ms | 4 | On | On | 1495.11 / 2126.67 / 3069.35 | 1.90 to 2.14 | 22.68 to 22.86 |
| 107 | GX10 | Installed | 1 MiB | 1 ms | 4 | Fixed | Fixed | 2461.47 / 5459.38 / 8437.62 | 2.14 to 2.04 | 22.86 to 23.52 |
| 108 | GX10 | Native | 1 MiB | 1 ms | 4 | Off | Off | 580.14 / 1250.56 / 1886.24 | 2.04 to 2.12 | 24.92 to 24.92 |
| 109 | GX10 | Installed | 1 MiB | 1 ms | 4 | Fixed | Fixed | 2370.66 / 5328.90 / 9269.94 | 2.12 to 1.95 | 23.89 to 25.12 |
| 110 | GX10 | Native | 1 MiB | 1 ms | 4 | On | Off | 1319.23 / 1946.62 / 2999.70 | 1.87 to 1.96 | 25.12 to 24.95 |
| 111 | GX10 | Native | 1 MiB | 1 ms | 4 | Off | On | 542.45 / 989.04 / 1723.95 | 1.96 to 1.89 | 24.95 to 24.79 |
| 112 | GX10 | Echo | 1 MiB | 1 ms | 4 | Off | On | 466.26 / 999.23 / 1367.95 | 1.89 to 1.89 | 24.17 to 24.17 |

## Warm single-request timing

Per-step times are measured medians in microseconds unless the heading says mean or inferred. The round-trip remainder includes the wire, reply signing and both hosts' completion polling. The benchmarks cannot separate those costs. Individual medians do not sum to the host API median.

| Requester | Payload | Body tag | Requester post | Exporter service | File read within service | Exporter response signing mean | Inferred round-trip remainder | Requester verify | Completion after verify | Requester copy |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Acer | 4 KiB | On | 0.67 | 0.86 | 0.32 | 0.79 | 6.03 | 1.26 | 0.13 | 0.06 |
| Acer | 4 KiB | Off | 0.56 | 0.86 | 0.32 | 0.30 | 5.39 | 0.59 | 0.08 | 0.32 |
| Acer | 1 MiB | On | 4.69 | 47.86 | 42.91 | 137.18 | 378.19 | 170.67 | 19.09 | 39.20 |
| Acer | 1 MiB | Off | 3.20 | 20.80 | 20.16 | 0.51 | 85.68 | 1.66 | 14.93 | 49.25 |
| GX10 | 4 KiB | On | 0.69 | 1.46 | 0.56 | 1.06 | 6.50 | 1.20 | 0.18 | 0.06 |
| GX10 | 4 KiB | Off | 0.53 | 1.42 | 0.54 | 0.45 | 5.76 | 0.54 | 0.14 | 0.21 |
| GX10 | 1 MiB | On | 1.86 | 23.46 | 22.27 | 128.07 | 316.87 | 171.26 | 9.82 | 28.74 |
| GX10 | 1 MiB | Off | 1.84 | 20.88 | 20.27 | 0.54 | 85.47 | 1.07 | 6.66 | 41.90 |

Each row below subtracts one measured median from another. These comparisons span runs under different observed loads. The differences do not isolate a causal cost.

| Requester | Payload | Effect of body tags with spin enabled | Effect of spin with body tags enabled | Spin hits with tags | Requester / exporter completion-channel events per read with both enabled |
| --- | --- | ---: | ---: | ---: | ---: |
| Acer | 4 KiB | +1.57 µs | -10.99 µs | 99.82% | 0.014 / 0.001 |
| Acer | 1 MiB | +501.38 µs | +12.83 µs | 0.01% | 1.052 / 0.917 |
| GX10 | 4 KiB | +1.97 µs | -8.85 µs | 99.89% | 0.002 / 0.001 |
| GX10 | 1 MiB | +395.28 µs | +71.65 µs | 0.00% | 0.998 / 0.993 |

With 1 ms pacing, the authenticated, spinning single 4 KiB read medians were 328.16 µs with the Acer requesting and 170.88 µs with the GX10 requesting. These host timings include wakeups. The exporter recorded about one completion-channel event per read in each direction. Every matrix file read used the warm nonblocking branch. The matrix supplies no cold-storage latency.

A completion-channel event can cover several reads. The event ratios exclude scheduler switches that did not signal those channels. The JSON has each host's measured run-queue wait for each arm. It cannot assign that wait to individual requests.

## Race, scope and fork checks

Both directions completed these functional checks. They prove the observed behavior in the scratch session. They do not measure production job teardown or all possible interleavings.

| Check | Result in both directions |
| --- | --- |
| Truncate race | The read ordered before truncation returned 4,096 original bytes. The next read returned exactly 1,000 original bytes. |
| Close race | The read ordered before close returned the 1,000 original bytes. The next read returned EBADF and zero bytes. Close released the file's descriptor. |
| Lease expiry | The last successful read returned 4,096 original bytes. The first expired read returned ETIMEDOUT and zero bytes. Expiry released the descriptor. |
| Lane loss | A pending read occupied a registered slot before the exporter closed. It returned ENOTCONN and zero bytes. Both ends released the slots and memory. The exporter released both remaining descriptors and its scratch reservation. |
| Scope and mode | Each mount read its own 4,096 bytes. Both cross-scope reads returned EBADF and zero bytes. Truncating the read-only handle returned EACCES. |
| Wrong lane proof | The connection failed with EACCES and released its requester registration. A connection with the issued proof then succeeded. |
| Fork with registered memory | The provider child exited successfully. A concurrent read returned the expected 4,096 bytes. The provider still had 17,956,864 bytes registered. This test covers Node child creation and one successful read. |

## Wasm boundary

The Acer guest clock measured 3263.76 µs for one direct 4 KiB read from the GX10. The host clock measured 1099.86 µs inside its filesystem callback, including 1070.30 µs in the native host API call. The inferred difference inside the callback was 29.55 µs. This sample cannot isolate JSPI and worker handoff time or establish a distribution.

The addon uses host buffers and one requester copy, including when the Wasm filesystem calls it. Guest memory stays outside the RDMA registration.
