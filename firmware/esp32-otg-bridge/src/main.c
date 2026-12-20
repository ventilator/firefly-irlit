#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "cJSON.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_http_server.h"
#include "esp_idf_version.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_random.h"
#include "esp_system.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "host/ble_hs.h"
#include "host/ble_uuid.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

#include "usb_serial_host.h"

#ifndef FIREFLY_OTG_FW_VERSION
#define FIREFLY_OTG_FW_VERSION "1.0.0"
#endif

static const char *TAG = "firefly_esp_otg";

#define BOOT_BUTTON_GPIO GPIO_NUM_0
#define NVS_NAMESPACE    "firefly_otg"

// Nordic UART Service UUIDs (little-endian byte order for NimBLE):
// Service: 6e400001-b5a3-f393-e0a9-e50e24dcca9e
// RX:      6e400002-b5a3-f393-e0a9-e50e24dcca9e (Write / Write Without Response)
// TX:      6e400003-b5a3-f393-e0a9-e50e24dcca9e (Notify)
// CTRL:    6e400004-b5a3-f393-e0a9-e50e24dcca9e (Read / Write / Notify JSON bridge control)
static const ble_uuid128_t UUID_NUS_SVC = BLE_UUID128_INIT(
    0x9e, 0xca, 0xdc, 0x24, 0x0e, 0xe5, 0xa9, 0xe0,
    0x93, 0xf3, 0xa3, 0xb5, 0x01, 0x00, 0x40, 0x6e);
static const ble_uuid128_t UUID_NUS_RX = BLE_UUID128_INIT(
    0x9e, 0xca, 0xdc, 0x24, 0x0e, 0xe5, 0xa9, 0xe0,
    0x93, 0xf3, 0xa3, 0xb5, 0x02, 0x00, 0x40, 0x6e);
static const ble_uuid128_t UUID_NUS_TX = BLE_UUID128_INIT(
    0x9e, 0xca, 0xdc, 0x24, 0x0e, 0xe5, 0xa9, 0xe0,
    0x93, 0xf3, 0xa3, 0xb5, 0x03, 0x00, 0x40, 0x6e);
static const ble_uuid128_t UUID_NUS_CTRL = BLE_UUID128_INIT(
    0x9e, 0xca, 0xdc, 0x24, 0x0e, 0xe5, 0xa9, 0xe0,
    0x93, 0xf3, 0xa3, 0xb5, 0x04, 0x00, 0x40, 0x6e);

static char s_dev_name[24] = "Firefly-ESP";
static char s_wifi_mode[8] = "off"; // "off", "sta", "ap"
static char s_wifi_ssid[65] = "";
static char s_wifi_pass[65] = "";
static char s_ws_token[33] = "";
static char s_ip_addr[20] = "";
static bool s_safe_usb_mode = false;

static uint8_t s_ble_addr_type = BLE_OWN_ADDR_PUBLIC;
static uint16_t s_ble_conn_handle = BLE_HS_CONN_HANDLE_NONE;
static uint16_t s_nus_tx_val_handle = 0;
static uint16_t s_nus_ctrl_val_handle = 0;
static bool s_nus_tx_notify = false;
static bool s_nus_ctrl_notify = false;

static httpd_handle_t s_httpd = NULL;
static int s_ws_fd = -1;
static esp_netif_t *s_sta_netif = NULL;
static esp_netif_t *s_ap_netif = NULL;
static bool s_wifi_stack_inited = false;

static void start_ble_advertising(void);
static void apply_wifi_config(void);

static bool ct_equal(const char *a, const char *b) {
    size_t la = strlen(a);
    size_t lb = strlen(b);
    if (la == 0 || la != lb) return false;
    uint8_t diff = 0;
    for (size_t i = 0; i < la; i++) {
        diff |= (uint8_t)(a[i] ^ b[i]);
    }
    return diff == 0;
}

static bool has_active_wireless_client(void) {
    return (s_ble_conn_handle != BLE_HS_CONN_HANDLE_NONE) || (s_ws_fd >= 0);
}

static void build_status_json(char *buf, size_t buf_size, bool include_ws_token) {
    usb_serial_status_t st;
    usb_serial_host_get_status(&st);
    cJSON *root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "type", "bridge-status");
    cJSON_AddStringToObject(root, "bridge", "Firefly-ESP");
    cJSON_AddStringToObject(root, "name", s_dev_name);
    cJSON_AddStringToObject(root, "fw", FIREFLY_OTG_FW_VERSION);
    cJSON_AddBoolToObject(root, "safe_usb_mode", s_safe_usb_mode);
    cJSON_AddBoolToObject(root, "otg_running", st.host_running);
    cJSON_AddBoolToObject(root, "usb_attached", st.attached);
    cJSON_AddNumberToObject(root, "vid", st.vid);
    cJSON_AddNumberToObject(root, "pid", st.pid);
    cJSON_AddStringToObject(root, "driver", usb_serial_driver_name(st.driver));
    cJSON_AddNumberToObject(root, "baud", st.line.baud_rate);
    cJSON_AddBoolToObject(root, "dtr", st.line.dtr);
    cJSON_AddBoolToObject(root, "rts", st.line.rts);
    cJSON_AddNumberToObject(root, "rx_bytes", (double)st.rx_bytes);
    cJSON_AddNumberToObject(root, "tx_bytes", (double)st.tx_bytes);
    cJSON_AddStringToObject(root, "wifi_mode", s_wifi_mode);
    cJSON_AddStringToObject(root, "ssid", s_wifi_ssid);
    cJSON_AddStringToObject(root, "ip", s_ip_addr);
    if (include_ws_token && s_ip_addr[0] != '\0' && s_ws_token[0] != '\0') {
        char ws_url[96];
        snprintf(ws_url, sizeof(ws_url), "ws://%s/ws?token=%s", s_ip_addr, s_ws_token);
        cJSON_AddStringToObject(root, "ws_url", ws_url);
    }
    if (!cJSON_PrintPreallocated(root, buf, (int)buf_size, false)) {
        snprintf(buf, buf_size, "{\"bridge\":\"Firefly-ESP\",\"usb_attached\":%s}",
                 st.attached ? "true" : "false");
    }
    cJSON_Delete(root);
}

static void notify_ble_ctrl_json(bool include_ws_token) {
    if (s_ble_conn_handle == BLE_HS_CONN_HANDLE_NONE || !s_nus_ctrl_notify) {
        return;
    }
    char json[384];
    build_status_json(json, sizeof(json), include_ws_token);
    struct os_mbuf *om = ble_hs_mbuf_from_flat(json, strlen(json));
    if (om) {
        ble_gatts_notify_custom(s_ble_conn_handle, s_nus_ctrl_val_handle, om);
    }
}

// ---------- NVS Configuration ----------

static void load_or_init_nvs_config(bool *out_skip_otg_once) {
    *out_skip_otg_once = false;
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h) != ESP_OK) {
        return;
    }
    size_t len = sizeof(s_wifi_mode);
    nvs_get_str(h, "wifi_mode", s_wifi_mode, &len);
    len = sizeof(s_wifi_ssid);
    nvs_get_str(h, "wifi_ssid", s_wifi_ssid, &len);
    len = sizeof(s_wifi_pass);
    nvs_get_str(h, "wifi_pass", s_wifi_pass, &len);
    len = sizeof(s_ws_token);
    if (nvs_get_str(h, "ws_token", s_ws_token, &len) != ESP_OK || strlen(s_ws_token) < 16) {
        uint8_t rnd[16];
        esp_fill_random(rnd, sizeof(rnd));
        for (int i = 0; i < 16; i++) {
            snprintf(&s_ws_token[i * 2], 3, "%02x", rnd[i]);
        }
        nvs_set_str(h, "ws_token", s_ws_token);
        nvs_commit(h);
    }
    uint8_t skip = 0;
    if (nvs_get_u8(h, "skip_otg", &skip) == ESP_OK && skip != 0) {
        *out_skip_otg_once = true;
        nvs_erase_key(h, "skip_otg");
        nvs_commit(h);
    }
    nvs_close(h);
}

static void save_wifi_nvs(const char *mode, const char *ssid, const char *pass) {
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h) != ESP_OK) return;
    if (mode) {
        strncpy(s_wifi_mode, mode, sizeof(s_wifi_mode) - 1);
        s_wifi_mode[sizeof(s_wifi_mode) - 1] = '\0';
        nvs_set_str(h, "wifi_mode", s_wifi_mode);
    }
    if (ssid) {
        strncpy(s_wifi_ssid, ssid, sizeof(s_wifi_ssid) - 1);
        s_wifi_ssid[sizeof(s_wifi_ssid) - 1] = '\0';
        nvs_set_str(h, "wifi_ssid", s_wifi_ssid);
    }
    if (pass) {
        strncpy(s_wifi_pass, pass, sizeof(s_wifi_pass) - 1);
        s_wifi_pass[sizeof(s_wifi_pass) - 1] = '\0';
        nvs_set_str(h, "wifi_pass", s_wifi_pass);
    }
    nvs_commit(h);
    nvs_close(h);
}

static void reboot_into_safe_usb_mode(void) {
    nvs_handle_t h;
    if (nvs_open(NVS_NAMESPACE, NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_u8(h, "skip_otg", 1);
        nvs_commit(h);
        nvs_close(h);
    }
    vTaskDelay(pdMS_TO_TICKS(150));
    esp_restart();
}

// ---------- Shared Command Parser (BLE 6e400004 & WebSocket JSON) ----------

static uint8_t parse_parity_str(const char *s) {
    if (!s) return 0;
    if (strcmp(s, "odd") == 0) return 1;
    if (strcmp(s, "even") == 0) return 2;
    return 0;
}

static void handle_json_control(const char *json_str, size_t len, bool allow_wifi_provision,
                                char *reply_buf, size_t reply_size) {
    if (reply_buf && reply_size > 0) reply_buf[0] = '\0';
    cJSON *doc = cJSON_ParseWithLength(json_str, len);
    if (!doc) return;

    const cJSON *cmd_item = cJSON_GetObjectItemCaseSensitive(doc, "cmd");
    const cJSON *type_item = cJSON_GetObjectItemCaseSensitive(doc, "type");
    const char *op = cJSON_IsString(cmd_item) ? cmd_item->valuestring
                   : (cJSON_IsString(type_item) ? type_item->valuestring : "");

    usb_serial_status_t cur;
    usb_serial_host_get_status(&cur);
    usb_serial_line_t line = cur.line;

    if (strcmp(op, "line") == 0 || strcmp(op, "serial-config") == 0) {
        const cJSON *baud = cJSON_GetObjectItemCaseSensitive(doc, "baud");
        if (!cJSON_IsNumber(baud)) baud = cJSON_GetObjectItemCaseSensitive(doc, "baudRate");
        if (cJSON_IsNumber(baud) && baud->valuedouble >= 1200 && baud->valuedouble <= 3000000) {
            line.baud_rate = (uint32_t)baud->valuedouble;
        }
        const cJSON *db = cJSON_GetObjectItemCaseSensitive(doc, "dataBits");
        if (cJSON_IsNumber(db) && (db->valueint == 7 || db->valueint == 8)) {
            line.data_bits = (uint8_t)db->valueint;
        }
        const cJSON *sb = cJSON_GetObjectItemCaseSensitive(doc, "stopBits");
        if (cJSON_IsNumber(sb) && (sb->valueint == 1 || sb->valueint == 2)) {
            line.stop_bits = (uint8_t)sb->valueint;
        }
        const cJSON *par = cJSON_GetObjectItemCaseSensitive(doc, "parity");
        if (cJSON_IsString(par)) {
            line.parity = parse_parity_str(par->valuestring);
        }
        const cJSON *dtr = cJSON_GetObjectItemCaseSensitive(doc, "dtr");
        if (!cJSON_IsBool(dtr)) dtr = cJSON_GetObjectItemCaseSensitive(doc, "dataTerminalReady");
        if (cJSON_IsBool(dtr)) line.dtr = cJSON_IsTrue(dtr);
        const cJSON *rts = cJSON_GetObjectItemCaseSensitive(doc, "rts");
        if (!cJSON_IsBool(rts)) rts = cJSON_GetObjectItemCaseSensitive(doc, "requestToSend");
        if (cJSON_IsBool(rts)) line.rts = cJSON_IsTrue(rts);

        usb_serial_host_set_line(&line);
        if (reply_buf && reply_size > 0) {
            build_status_json(reply_buf, reply_size, allow_wifi_provision);
        }
    } else if (strcmp(op, "signals") == 0 || strcmp(op, "serial-signals") == 0) {
        const cJSON *dtr = cJSON_GetObjectItemCaseSensitive(doc, "dataTerminalReady");
        if (!cJSON_IsBool(dtr)) dtr = cJSON_GetObjectItemCaseSensitive(doc, "dtr");
        const cJSON *rts = cJSON_GetObjectItemCaseSensitive(doc, "requestToSend");
        if (!cJSON_IsBool(rts)) rts = cJSON_GetObjectItemCaseSensitive(doc, "rts");
        bool new_dtr = cJSON_IsBool(dtr) ? cJSON_IsTrue(dtr) : line.dtr;
        bool new_rts = cJSON_IsBool(rts) ? cJSON_IsTrue(rts) : line.rts;
        usb_serial_host_set_signals(new_dtr, new_rts);
    } else if (strcmp(op, "ping") == 0 || strcmp(op, "status") == 0 || strcmp(op, "wifi_info") == 0) {
        if (reply_buf && reply_size > 0) {
            build_status_json(reply_buf, reply_size, allow_wifi_provision && strcmp(op, "wifi_info") == 0);
        }
    } else if (allow_wifi_provision && strcmp(op, "wifi") == 0) {
        const cJSON *mode = cJSON_GetObjectItemCaseSensitive(doc, "mode");
        const cJSON *ssid = cJSON_GetObjectItemCaseSensitive(doc, "ssid");
        const cJSON *pass = cJSON_GetObjectItemCaseSensitive(doc, "password");
        save_wifi_nvs(cJSON_IsString(mode) ? mode->valuestring : "sta",
                      cJSON_IsString(ssid) ? ssid->valuestring : NULL,
                      cJSON_IsString(pass) ? pass->valuestring : NULL);
        apply_wifi_config();
        if (reply_buf && reply_size > 0) {
            build_status_json(reply_buf, reply_size, true);
        }
    } else if (allow_wifi_provision && (strcmp(op, "safe_boot") == 0 || strcmp(op, "dfu") == 0)) {
        cJSON_Delete(doc);
        reboot_into_safe_usb_mode();
        return;
    }

    cJSON_Delete(doc);
}

// ---------- USB -> Wireless RX Forwarding ----------

typedef struct {
    httpd_handle_t hd;
    int fd;
    size_t len;
    uint8_t data[256];
} ws_tx_job_t;

static void ws_async_send_cb(void *arg) {
    ws_tx_job_t *job = (ws_tx_job_t *)arg;
    if (job->hd && job->fd >= 0) {
        httpd_ws_frame_t frame = {
            .final = true,
            .fragmented = false,
            .type = HTTPD_WS_TYPE_BINARY,
            .payload = job->data,
            .len = job->len,
        };
        httpd_ws_send_frame_async(job->hd, job->fd, &frame);
    }
    free(job);
}

static void on_usb_rx_bytes(const uint8_t *data, size_t len, void *ctx) {
    (void)ctx;
    if (!data || len == 0) return;

    // 1. Forward to BLE NUS TX notifications (chunked to negotiated ATT MTU - 3).
    if (s_ble_conn_handle != BLE_HS_CONN_HANDLE_NONE && s_nus_tx_notify) {
        uint16_t mtu = ble_att_mtu(s_ble_conn_handle);
        size_t max_chunk = (mtu > 23) ? (size_t)(mtu - 3) : 20;
        if (max_chunk > 244) max_chunk = 244;
        size_t off = 0;
        while (off < len) {
            size_t chunk = (len - off > max_chunk) ? max_chunk : (len - off);
            struct os_mbuf *om = ble_hs_mbuf_from_flat(data + off, chunk);
            if (!om) break;
            if (ble_gatts_notify_custom(s_ble_conn_handle, s_nus_tx_val_handle, om) != 0) {
                break;
            }
            off += chunk;
        }
    }

    // 2. Forward to active Wi-Fi WebSocket client as binary frames.
    if (s_httpd && s_ws_fd >= 0) {
        size_t off = 0;
        while (off < len) {
            size_t chunk = (len - off > 256) ? 256 : (len - off);
            ws_tx_job_t *job = (ws_tx_job_t *)malloc(sizeof(ws_tx_job_t));
            if (!job) break;
            job->hd = s_httpd;
            job->fd = s_ws_fd;
            job->len = chunk;
            memcpy(job->data, data + off, chunk);
            if (httpd_queue_work(s_httpd, ws_async_send_cb, job) != ESP_OK) {
                free(job);
                break;
            }
            off += chunk;
        }
    }
}

static void on_usb_state_change(const usb_serial_status_t *status, void *ctx) {
    (void)status;
    (void)ctx;
    notify_ble_ctrl_json(false);
}

// ---------- NimBLE GATT & GAP ----------

static int gatt_nus_access_cb(uint16_t conn_handle, uint16_t attr_handle,
                              struct ble_gatt_access_ctxt *ctxt, void *arg) {
    (void)conn_handle;
    (void)attr_handle;
    (void)arg;
    const ble_uuid_t *uuid = ctxt->chr->uuid;

    if (ble_uuid_cmp(uuid, &UUID_NUS_RX.u) == 0) {
        if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) {
            return BLE_ATT_ERR_UNLIKELY;
        }
        uint16_t len = OS_MBUF_PKTLEN(ctxt->om);
        if (len == 0 || len > 512) return 0;
        uint8_t buf[512];
        uint16_t copied = 0;
        if (ble_hs_mbuf_to_flat(ctxt->om, buf, len, &copied) == 0 && copied > 0) {
            usb_serial_host_write(buf, copied, 400);
        }
        return 0;
    }

    if (ble_uuid_cmp(uuid, &UUID_NUS_CTRL.u) == 0) {
        if (ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR) {
            char json[384];
            build_status_json(json, sizeof(json), false);
            return os_mbuf_append(ctxt->om, json, strlen(json)) == 0 ? 0 : BLE_ATT_ERR_INSUFFICIENT_RES;
        }
        if (ctxt->op == BLE_GATT_ACCESS_OP_WRITE_CHR) {
            uint16_t len = OS_MBUF_PKTLEN(ctxt->om);
            if (len == 0 || len >= 384) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
            char cmd_buf[384];
            uint16_t copied = 0;
            if (ble_hs_mbuf_to_flat(ctxt->om, cmd_buf, len, &copied) == 0 && copied > 0) {
                cmd_buf[copied] = '\0';
                char reply[384];
                handle_json_control(cmd_buf, copied, true, reply, sizeof(reply));
                if (reply[0] != '\0' && s_ble_conn_handle != BLE_HS_CONN_HANDLE_NONE && s_nus_ctrl_notify) {
                    struct os_mbuf *om = ble_hs_mbuf_from_flat(reply, strlen(reply));
                    if (om) {
                        ble_gatts_notify_custom(s_ble_conn_handle, s_nus_ctrl_val_handle, om);
                    }
                }
            }
            return 0;
        }
    }

    return 0;
}

static const struct ble_gatt_svc_def s_gatt_svcs[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &UUID_NUS_SVC.u,
        .characteristics = (struct ble_gatt_chr_def[]) {
            {
                .uuid = &UUID_NUS_RX.u,
                .access_cb = gatt_nus_access_cb,
                .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP,
            },
            {
                .uuid = &UUID_NUS_TX.u,
                .access_cb = gatt_nus_access_cb,
                .val_handle = &s_nus_tx_val_handle,
                .flags = BLE_GATT_CHR_F_NOTIFY,
            },
            {
                .uuid = &UUID_NUS_CTRL.u,
                .access_cb = gatt_nus_access_cb,
                .val_handle = &s_nus_ctrl_val_handle,
                .flags = BLE_GATT_CHR_F_READ | BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP | BLE_GATT_CHR_F_NOTIFY,
            },
            { 0 },
        },
    },
    { 0 },
};

static int ble_gap_event_cb(struct ble_gap_event *event, void *arg) {
    (void)arg;
    switch (event->type) {
        case BLE_GAP_EVENT_CONNECT:
            if (event->connect.status == 0) {
                s_ble_conn_handle = event->connect.conn_handle;
                ble_gattc_exchange_mtu(s_ble_conn_handle, NULL, NULL);
                ESP_LOGI(TAG, "BLE client connected (handle=%u)", s_ble_conn_handle);
            } else {
                start_ble_advertising();
            }
            return 0;

        case BLE_GAP_EVENT_DISCONNECT:
            ESP_LOGI(TAG, "BLE client disconnected");
            s_ble_conn_handle = BLE_HS_CONN_HANDLE_NONE;
            s_nus_tx_notify = false;
            s_nus_ctrl_notify = false;
            if (!has_active_wireless_client()) {
                usb_serial_host_emergency_off();
            }
            start_ble_advertising();
            return 0;

        case BLE_GAP_EVENT_SUBSCRIBE:
            if (event->subscribe.attr_handle == s_nus_tx_val_handle) {
                s_nus_tx_notify = event->subscribe.cur_notify != 0;
            } else if (event->subscribe.attr_handle == s_nus_ctrl_val_handle) {
                s_nus_ctrl_notify = event->subscribe.cur_notify != 0;
                if (s_nus_ctrl_notify) {
                    notify_ble_ctrl_json(false);
                }
            }
            return 0;

        case BLE_GAP_EVENT_ADV_COMPLETE:
            start_ble_advertising();
            return 0;

        default:
            return 0;
    }
}

static void start_ble_advertising(void) {
    struct ble_hs_adv_fields adv = {0};
    adv.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    adv.name = (const uint8_t *)s_dev_name;
    adv.name_len = (uint8_t)strlen(s_dev_name);
    adv.name_is_complete = 1;
    ble_gap_adv_set_fields(&adv);

    struct ble_hs_adv_fields rsp = {0};
    rsp.uuids128 = (ble_uuid128_t *)&UUID_NUS_SVC;
    rsp.num_uuids128 = 1;
    rsp.uuids128_is_complete = 1;
    ble_gap_adv_rsp_set_fields(&rsp);

    struct ble_gap_adv_params params = {0};
    params.conn_mode = BLE_GAP_CONN_MODE_UND;
    params.disc_mode = BLE_GAP_DISC_MODE_GEN;
    params.itvl_min = BLE_GAP_ADV_FAST_INTERVAL1_MIN;
    params.itvl_max = BLE_GAP_ADV_FAST_INTERVAL1_MAX;
    ble_gap_adv_start(s_ble_addr_type, NULL, BLE_HS_FOREVER, &params, ble_gap_event_cb, NULL);
}

static void ble_on_sync(void) {
    ble_hs_util_ensure_addr(0);
    ble_hs_id_infer_auto(0, &s_ble_addr_type);
    start_ble_advertising();
    ESP_LOGI(TAG, "BLE NUS advertising started as %s", s_dev_name);
}

static void nimble_host_task(void *param) {
    (void)param;
    nimble_port_run();
    nimble_port_freertos_deinit();
}

static void init_ble_bridge(void) {
    uint8_t mac[6] = {0};
    esp_read_mac(mac, ESP_MAC_BT);
    snprintf(s_dev_name, sizeof(s_dev_name), "Firefly-ESP-%02X%02X", mac[4], mac[5]);

    ESP_ERROR_CHECK(nimble_port_init());
    ble_hs_cfg.sync_cb = ble_on_sync;
    ble_att_set_preferred_mtu(256);

    ble_svc_gap_init();
    ble_svc_gatt_init();
    ble_svc_gap_device_name_set(s_dev_name);
    ESP_ERROR_CHECK(ble_gatts_count_cfg(s_gatt_svcs));
    ESP_ERROR_CHECK(ble_gatts_add_svcs(s_gatt_svcs));

    nimble_port_freertos_init(nimble_host_task);
}

// ---------- Wi-Fi + HTTP /status + WebSocket /ws ----------

static bool is_allowed_origin(httpd_req_t *req) {
    char origin[128];
    if (httpd_req_get_hdr_value_str(req, "Origin", origin, sizeof(origin)) != ESP_OK) {
        return true; // Non-browser or same-origin navigation without Origin
    }
    if (strncmp(origin, "http://localhost", 16) == 0 ||
        strncmp(origin, "http://127.0.0.1", 16) == 0 ||
        strncmp(origin, "https://localhost", 17) == 0 ||
        strncmp(origin, "file://", 7) == 0) {
        return true;
    }
    if (s_ip_addr[0] != '\0' && strstr(origin, s_ip_addr) != NULL) {
        return true;
    }
    // Permit HTTPS static PWA origins (e.g. GitHub/GitLab Pages) only when valid WS token is supplied.
    return strncmp(origin, "https://", 8) == 0 || strncmp(origin, "http://192.168.", 15) == 0 ||
           strncmp(origin, "http://10.", 10) == 0;
}

static esp_err_t http_status_handler(httpd_req_t *req) {
    if (!is_allowed_origin(req)) {
        httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Origin not permitted");
        return ESP_FAIL;
    }
    char json[384];
    build_status_json(json, sizeof(json), false);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_send(req, json, HTTPD_RESP_USE_STRLEN);
}

static bool verify_ws_token_from_query(httpd_req_t *req) {
    if (s_ws_token[0] == '\0') return true;
    char query[128];
    char tok[64];
    if (httpd_req_get_url_query_str(req, query, sizeof(query)) != ESP_OK) {
        return false;
    }
    if (httpd_query_key_value(query, "token", tok, sizeof(tok)) != ESP_OK) {
        return false;
    }
    return ct_equal(tok, s_ws_token);
}

static esp_err_t http_ws_handler(httpd_req_t *req) {
    if (req->method == HTTP_GET) {
        if (!is_allowed_origin(req) || !verify_ws_token_from_query(req)) {
            httpd_resp_send_err(req, HTTPD_403_FORBIDDEN, "Invalid or missing bridge token");
            return ESP_FAIL;
        }
        s_ws_fd = httpd_req_to_sockfd(req);
        ESP_LOGI(TAG, "WebSocket client connected (fd=%d)", s_ws_fd);
        return ESP_OK;
    }

    httpd_ws_frame_t pkt = {0};
    pkt.type = HTTPD_WS_TYPE_BINARY;
    esp_err_t ret = httpd_ws_recv_frame(req, &pkt, 0);
    if (ret != ESP_OK) return ret;

    if (pkt.type == HTTPD_WS_TYPE_CLOSE) {
        if (s_ws_fd == httpd_req_to_sockfd(req)) {
            s_ws_fd = -1;
            if (!has_active_wireless_client()) {
                usb_serial_host_emergency_off();
            }
        }
        return ESP_OK;
    }

    if (pkt.len == 0 || pkt.len > 1024) return ESP_OK;
    uint8_t *buf = (uint8_t *)malloc(pkt.len + 1);
    if (!buf) return ESP_ERR_NO_MEM;
    pkt.payload = buf;
    ret = httpd_ws_recv_frame(req, &pkt, pkt.len);
    if (ret == ESP_OK) {
        buf[pkt.len] = '\0';
        if (pkt.type == HTTPD_WS_TYPE_TEXT && buf[0] == '{') {
            char reply[384];
            handle_json_control((const char *)buf, pkt.len, false, reply, sizeof(reply));
            if (reply[0] != '\0') {
                httpd_ws_frame_t resp = {
                    .final = true,
                    .type = HTTPD_WS_TYPE_TEXT,
                    .payload = (uint8_t *)reply,
                    .len = strlen(reply),
                };
                httpd_ws_send_frame(req, &resp);
            }
        } else {
            usb_serial_host_write(buf, pkt.len, 400);
        }
    }
    free(buf);
    return ret;
}

static void ws_close_fd_cb(httpd_handle_t hd, int sockfd) {
    (void)hd;
    if (sockfd == s_ws_fd) {
        s_ws_fd = -1;
        ESP_LOGI(TAG, "WebSocket socket closed");
        if (!has_active_wireless_client()) {
            usb_serial_host_emergency_off();
        }
    }
    close(sockfd);
}

static void start_http_ws_server(void) {
    if (s_httpd) return;
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.close_fn = ws_close_fd_cb;
    cfg.lru_purge_enable = true;
    if (httpd_start(&s_httpd, &cfg) != ESP_OK) {
        return;
    }
    static const httpd_uri_t uri_status = {
        .uri = "/status",
        .method = HTTP_GET,
        .handler = http_status_handler,
    };
    static const httpd_uri_t uri_ws = {
        .uri = "/ws",
        .method = HTTP_GET,
        .handler = http_ws_handler,
        .is_websocket = true,
    };
    httpd_register_uri_handler(s_httpd, &uri_status);
    httpd_register_uri_handler(s_httpd, &uri_ws);
}

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data) {
    (void)arg;
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        s_ip_addr[0] = '\0';
        if (strcmp(s_wifi_mode, "sta") == 0) {
            esp_wifi_connect();
        }
        notify_ble_ctrl_json(false);
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *ev = (ip_event_got_ip_t *)data;
        snprintf(s_ip_addr, sizeof(s_ip_addr), IPSTR, IP2STR(&ev->ip_info.ip));
        ESP_LOGI(TAG, "Wi-Fi STA connected: ip=%s", s_ip_addr);
        start_http_ws_server();
        notify_ble_ctrl_json(true);
    }
}

static void apply_wifi_config(void) {
    if (strcmp(s_wifi_mode, "off") == 0 || (strcmp(s_wifi_mode, "sta") == 0 && s_wifi_ssid[0] == '\0')) {
        if (s_wifi_stack_inited) {
            esp_wifi_stop();
        }
        s_ip_addr[0] = '\0';
        return;
    }

    if (!s_wifi_stack_inited) {
        ESP_ERROR_CHECK(esp_netif_init());
        ESP_ERROR_CHECK(esp_event_loop_create_default());
        s_sta_netif = esp_netif_create_default_wifi_sta();
        s_ap_netif = esp_netif_create_default_wifi_ap();
        wifi_init_config_t init_cfg = WIFI_INIT_CONFIG_DEFAULT();
        ESP_ERROR_CHECK(esp_wifi_init(&init_cfg));
        ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &wifi_event_handler, NULL));
        ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &wifi_event_handler, NULL));
        s_wifi_stack_inited = true;
    } else {
        esp_wifi_stop();
    }

    if (strcmp(s_wifi_mode, "ap") == 0) {
        wifi_config_t ap_cfg = {0};
        const char *ap_ssid = s_wifi_ssid[0] ? s_wifi_ssid : s_dev_name;
        strncpy((char *)ap_cfg.ap.ssid, ap_ssid, sizeof(ap_cfg.ap.ssid) - 1);
        ap_cfg.ap.ssid_len = (uint8_t)strlen((const char *)ap_cfg.ap.ssid);
        ap_cfg.ap.max_connection = 2;
        if (strlen(s_wifi_pass) >= 8) {
            strncpy((char *)ap_cfg.ap.password, s_wifi_pass, sizeof(ap_cfg.ap.password) - 1);
            ap_cfg.ap.authmode = WIFI_AUTH_WPA2_PSK;
        } else {
            // Refuse unauthenticated SoftAP — fall back to BLE-only if WPA2 passphrase is <8 chars.
            ESP_LOGW(TAG, "Refusing SoftAP without >=8 char WPA2 password; keeping Wi-Fi off");
            return;
        }
        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_AP));
        ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_AP, &ap_cfg));
        ESP_ERROR_CHECK(esp_wifi_start());
        strncpy(s_ip_addr, "192.168.4.1", sizeof(s_ip_addr) - 1);
        start_http_ws_server();
        notify_ble_ctrl_json(true);
    } else {
        wifi_config_t sta_cfg = {0};
        strncpy((char *)sta_cfg.sta.ssid, s_wifi_ssid, sizeof(sta_cfg.sta.ssid) - 1);
        strncpy((char *)sta_cfg.sta.password, s_wifi_pass, sizeof(sta_cfg.sta.password) - 1);
        ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
        ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &sta_cfg));
        ESP_ERROR_CHECK(esp_wifi_start());
    }
}

// ---------- Single-USB-Port BOOT Escape Hatch ----------

static bool check_boot_button_escape_hatch(void) {
    gpio_config_t io = {
        .pin_bit_mask = (1ULL << BOOT_BUTTON_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&io);

    // Sample GPIO0 during a 1.2 s startup window so single-USB-C boards (XIAO ESP32S3,
    // ESP32-S3-Zero, SuperMini, QT Py) stay in USB-Serial-JTAG PC mode when BOOT is held.
    for (int i = 0; i < 24; i++) {
        if (gpio_get_level(BOOT_BUTTON_GPIO) == 0) {
            return true;
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
    return false;
}

void app_main(void) {
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    bool skip_otg_once = false;
    load_or_init_nvs_config(&skip_otg_once);
    s_safe_usb_mode = skip_otg_once || check_boot_button_escape_hatch();

    init_ble_bridge();
    apply_wifi_config();

    if (s_safe_usb_mode) {
        ESP_LOGW(TAG, "Safe USB Device Mode active (BOOT held or requested): USB-OTG Host skipped so single USB-C port stays open for PC flashing.");
    } else {
        ESP_LOGI(TAG, "Starting native USB-OTG Host on GPIO19 (D-) / GPIO20 (D+)...");
        esp_err_t usb_err = usb_serial_host_start(on_usb_rx_bytes, on_usb_state_change, NULL);
        if (usb_err != ESP_OK) {
            ESP_LOGE(TAG, "USB-OTG Host failed to start: %s", esp_err_to_name(usb_err));
        }
    }
}
