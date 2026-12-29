// 游戏内世界地图没有格子、但可以挂机的地图，在选图浮层的「幻影·特殊地图」页签按分组列出。
// 名称统一取自 /ke/mapnames.json。覆盖范围由 test/ke-worldmap.test.ts 对照 /ke/map-mobs.json 检查，
// 故意不收录的地图（副本、PvP、新手图等）也写在该测试里。
//
// 缩略图在 public/ke/worldmap/tiles/（60x60 PNG，品红透明底换成黑色），来源：
//   - 默认：https://rodata.ltsd.ro/ro/client_re/data/texture/유저인터페이스/map/<代码>.bmp
//   - dic_dun03、teg_dun01/02、gld_dun0x_2：按客户端 resnametable.txt 复用其他地图的小地图
//   - 客户端没有小地图的 tur_dun05、yggdrasil01、prt_castle、alb_ship、un_bunker、ver_tunn、rockmi2、
//     harboro2、ecl_tdun04、kh_kiehl01：https://file5s.ratemyserver.net/maps_xl/<代码>.gif

export const EXTRA_MAP_GROUPS: { name: string; codes: string[] }[] = [
  {
    name: "幻影地图",
    codes: [
      "iz_d04_i", "iz_d05_i", "tur_d03_i", "tur_d04_i", "ant_d02_i", "com_d02_i",
      "ein_d02_i", "gef_d01_i", "ice_d03_i", "pay_d03_i", "prt_mz03_i",
    ],
  },
  {
    name: "梦魇·深渊地图",
    codes: [
      "gl_cas01_", "gl_cas02_", "gl_chyard_", "c_tower2_", "c_tower3_", "moc_prydn1", "moc_prydn2",
      "lhz_dun_n", "treasure_n1", "treasure_n2", "dic_dun03",
    ],
  },
  {
    name: "地下城",
    codes: [
      "gl_step", "mag_dun03", "ein_dun03", "tur_dun05", "abyss_04", "odin_past", "nyd_dun01", "kh_kiehl01",
      "ecl_tdun01", "ecl_tdun02", "ecl_tdun03", "ecl_tdun04", "nif_dun01", "nif_dun02", "teg_dun01", "teg_dun02",
      "dew_dun02", "ma_dun01", "mal_dun01", "yggdrasil01", "prt_prison", "prt_castle", "alb_ship",
    ],
  },
  {
    name: "贝鲁兹·鲁杜斯·研究所",
    codes: [
      "verus01", "verus02", "verus03", "un_bunker", "ver_eju", "ver_tunn",
      "sp_rudus", "sp_rudus2", "sp_rudus3", "sp_rudus4", "sp_os", "slabw01", "amicitia1", "amicitia2",
    ],
  },
  {
    name: "霸肋门德",
    codes: ["ba_maison", "ba_bath", "ba_lib", "ba_lost", "ba_2whs01", "ba_2whs02", "ba_pw01", "ba_pw02", "ba_pw03"],
  },
  {
    name: "洛克里奇·特殊区域",
    codes: ["rockrdg1", "rockrdg2", "rockmi1", "rockmi2", "harboro2", "moro_vol", "force_map3", "prt_q"],
  },
  {
    name: "公会地下城",
    codes: [
      "gld_dun01", "gld_dun02", "gld_dun03", "gld_dun04", "gld_dun01_2", "gld_dun02_2", "gld_dun03_2", "gld_dun04_2",
      "gld2_pay", "gld2_ald", "gld2_prt", "gld2_gef", "arug_dun01", "schg_dun01",
    ],
  },
];
