/* 0号App 的 LibRaw 胶水层：只调用 LibRaw 公开 C API（libraw.h），
 * 取出未去马赛克的原始 CFA 数据与元数据，不做任何处理（不白平衡、不伽马、不去拜耳）。
 * 本文件以 MIT 协议发布；与 LibRaw 链接得到的 libraw.wasm 整体按 LibRaw 的 LGPL-2.1 发布。 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten/emscripten.h>
#include "libraw/libraw.h"

static char json[16384];

static void jstr(char **p, const char *key, const char *v) {
  *p += sprintf(*p, "\"%s\":\"", key);
  for (; v && *v; v++) {
    unsigned char c = (unsigned char)*v;
    if (c == '"' || c == '\\') *p += sprintf(*p, "\\%c", c);
    else if (c < 0x20) continue;
    else { **p = c; (*p)++; }
  }
  *p += sprintf(*p, "\",");
}

EMSCRIPTEN_KEEPALIVE libraw_data_t *lr_open(const void *buf, int size, int *err) {
  libraw_data_t *lr = libraw_init(0);
  if (!lr) { *err = -1; return 0; }
  int r = libraw_open_buffer(lr, buf, (size_t)size);
  if (r == 0) r = libraw_unpack(lr);
  *err = r;
  if (r != 0) { libraw_close(lr); return 0; }
  return lr;
}

EMSCRIPTEN_KEEPALIVE const char *lr_strerror(int e) { return libraw_strerror(e); }
EMSCRIPTEN_KEEPALIVE const char *lr_version(void) { return libraw_version(); }
EMSCRIPTEN_KEEPALIVE void lr_close(libraw_data_t *lr) { if (lr) libraw_close(lr); }

/* 原始数据指针：单通道 CFA（raw_image）；其它（color3/color4/float）返回 0 并在 info 里说明 */
EMSCRIPTEN_KEEPALIVE unsigned short *lr_raw(libraw_data_t *lr) { return lr->rawdata.raw_image; }
EMSCRIPTEN_KEEPALIVE unsigned short *lr_color4(libraw_data_t *lr) { return lr->rawdata.color4_image ? lr->rawdata.color4_image[0] : 0; }
EMSCRIPTEN_KEEPALIVE unsigned short *lr_color3(libraw_data_t *lr) { return lr->rawdata.color3_image ? lr->rawdata.color3_image[0] : 0; }

EMSCRIPTEN_KEEPALIVE const char *lr_info(libraw_data_t *lr) {
  char *p = json;
  libraw_image_sizes_t *S = &lr->sizes;
  libraw_iparams_t *I = &lr->idata;
  libraw_colordata_t *C = &lr->color;
  libraw_imgother_t *O = &lr->other;
  libraw_lensinfo_t *L = &lr->lens;
  int i, j;
  p += sprintf(p, "{");
  jstr(&p, "libraw", libraw_version());
  jstr(&p, "make", I->make); jstr(&p, "model", I->model);
  jstr(&p, "normalized_make", I->normalized_make); jstr(&p, "normalized_model", I->normalized_model);
  jstr(&p, "software", I->software);
  jstr(&p, "cdesc", I->cdesc);
  p += sprintf(p, "\"colors\":%d,\"filters\":%u,\"is_foveon\":%u,\"dng_version\":%u,", I->colors, I->filters, I->is_foveon, I->dng_version);
  p += sprintf(p, "\"raw_width\":%u,\"raw_height\":%u,\"raw_pitch\":%u,\"width\":%u,\"height\":%u,\"top_margin\":%u,\"left_margin\":%u,\"flip\":%d,\"pixel_aspect\":%g,",
               S->raw_width, S->raw_height, S->raw_pitch, S->width, S->height, S->top_margin, S->left_margin, S->flip, S->pixel_aspect);
  p += sprintf(p, "\"layout\":\"%s\",", lr->rawdata.raw_image ? "cfa" : lr->rawdata.color4_image ? "color4" : lr->rawdata.color3_image ? "color3" : lr->rawdata.float_image ? "float" : "none");
  /* 可见区域坐标下的 CFA 颜色（libraw_COLOR 已考虑边距），6x6 覆盖拜耳与 X-Trans */
  p += sprintf(p, "\"pattern\":[");
  for (i = 0; i < 6; i++) for (j = 0; j < 6; j++) p += sprintf(p, "%d%s", I->filters ? libraw_COLOR(lr, i, j) : -1, (i == 5 && j == 5) ? "" : ",");
  p += sprintf(p, "],\"black\":%u,\"cblack\":[", C->black);
  for (i = 0; i < 6 + 36; i++) p += sprintf(p, "%u%s", C->cblack[i], i == 41 ? "" : ",");
  p += sprintf(p, "],\"maximum\":%u,\"data_maximum\":%u,\"linear_max\":[%u,%u,%u,%u],", C->maximum, C->data_maximum,
               C->linear_max[0], C->linear_max[1], C->linear_max[2], C->linear_max[3]);
  p += sprintf(p, "\"cam_mul\":[%g,%g,%g,%g],\"pre_mul\":[%g,%g,%g,%g],", C->cam_mul[0], C->cam_mul[1], C->cam_mul[2], C->cam_mul[3],
               C->pre_mul[0], C->pre_mul[1], C->pre_mul[2], C->pre_mul[3]);
  p += sprintf(p, "\"iso\":%g,\"shutter\":%g,\"aperture\":%g,\"focal_len\":%g,\"timestamp\":%lld,\"shot_order\":%u,",
               O->iso_speed, O->shutter, O->aperture, O->focal_len, (long long)O->timestamp, O->shot_order);
  jstr(&p, "artist", O->artist);
  jstr(&p, "lens", L->Lens); jstr(&p, "lens_make", L->LensMake);
  p += sprintf(p, "\"focal35\":%u,\"lens_min_focal\":%g,\"lens_max_focal\":%g,", L->FocalLengthIn35mmFormat, L->MinFocal, L->MaxFocal);
  jstr(&p, "body_serial", lr->shootinginfo.BodySerial);
  p += sprintf(p, "\"sensor_temp\":%g,\"camera_temp\":%g,", lr->makernotes.common.SensorTemperature, lr->makernotes.common.CameraTemperature);
  {
    libraw_gps_info_t *G = &O->parsed_gps;
    p += sprintf(p, "\"gps\":{\"parsed\":%d,\"lat\":[%g,%g,%g],\"lon\":[%g,%g,%g],\"alt\":%g,\"latref\":\"%c\",\"lonref\":\"%c\",\"altref\":%d},",
                 G->gpsparsed, G->latitude[0], G->latitude[1], G->latitude[2], G->longitude[0], G->longitude[1], G->longitude[2], G->altitude,
                 G->latref ? G->latref : ' ', G->longref ? G->longref : ' ', G->altref);
  }
  p += sprintf(p, "\"ok\":1}");
  return json;
}
