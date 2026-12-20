#include "usb_serial_host.h"

#include <string.h>
#include "esp_check.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "usb/usb_host.h"
#include "usb/usb_types_ch9.h"

static const char *TAG = "usb_otg_psu";

#define VID_FNIRSI  0x2E3C
#define PID_DPS150  0x5740
#define VID_PICO    0x2E8A
#define VID_SILABS  0x10C4
#define VID_WCH     0x1A86
#define PID_CH340   0x7523
#define VID_FTDI    0x0403
#define VID_PROLIFIC 0x067B

typedef struct {
    usb_host_client_handle_t client_hdl;
    usb_device_handle_t dev_hdl;
    uint8_t pending_dev_addr;
    bool close_pending;

    bool host_running;
    bool attached;
    bool dirty_session;
    uint16_t vid;
    uint16_t pid;
    usb_serial_driver_t driver;
    usb_serial_line_t line;

    int ctrl_intf;
    int data_intf;
    uint8_t ep_in;
    uint16_t ep_in_mps;
    uint8_t ep_out;
    uint16_t ep_out_mps;

    usb_transfer_t *rx_xfer;
    usb_transfer_t *tx_xfer;
    usb_transfer_t *ctrl_xfer;

    SemaphoreHandle_t lock;
    SemaphoreHandle_t tx_mutex;
    SemaphoreHandle_t tx_done;
    SemaphoreHandle_t ctrl_done;

    uint64_t rx_bytes;
    uint64_t tx_bytes;

    usb_serial_rx_cb_t rx_cb;
    usb_serial_state_cb_t state_cb;
    void *cb_ctx;
} host_ctx_t;

static host_ctx_t s_ctx = {
    .ctrl_intf = -1,
    .data_intf = -1,
    .line = {
        .baud_rate = 115200,
        .data_bits = 8,
        .stop_bits = 1,
        .parity = 0,
        .dtr = false,
        .rts = true,
    },
};

const char *usb_serial_driver_name(usb_serial_driver_t drv) {
    switch (drv) {
        case USB_DRV_CDC: return "cdc-acm";
        case USB_DRV_CP210X: return "cp210x";
        case USB_DRV_CH34X: return "ch34x";
        case USB_DRV_FTDI: return "ftdi";
        case USB_DRV_PL2303: return "pl2303";
        case USB_DRV_GENERIC_BULK: return "bulk";
        default: return "none";
    }
}

static void notify_state(void) {
    if (!s_ctx.state_cb) return;
    usb_serial_status_t snap;
    usb_serial_host_get_status(&snap);
    s_ctx.state_cb(&snap, s_ctx.cb_ctx);
}

static void ctrl_xfer_cb(usb_transfer_t *xfer) {
    (void)xfer;
    xSemaphoreGive(s_ctx.ctrl_done);
}

static esp_err_t send_ctrl_req(uint8_t bmRequestType, uint8_t bRequest, uint16_t wValue,
                               uint16_t wIndex, const void *payload, uint16_t wLength) {
    if (!s_ctx.attached || !s_ctx.dev_hdl || !s_ctx.ctrl_xfer) {
        return ESP_ERR_INVALID_STATE;
    }
    if (sizeof(usb_setup_packet_t) + wLength > s_ctx.ctrl_xfer->data_buffer_size) {
        return ESP_ERR_INVALID_SIZE;
    }
    xSemaphoreTake(s_ctx.tx_mutex, portMAX_DELAY);
    xSemaphoreTake(s_ctx.ctrl_done, 0);

    usb_setup_packet_t *setup = (usb_setup_packet_t *)s_ctx.ctrl_xfer->data_buffer;
    setup->bmRequestType = bmRequestType;
    setup->bRequest = bRequest;
    setup->wValue = wValue;
    setup->wIndex = wIndex;
    setup->wLength = wLength;
    if (wLength > 0 && payload) {
        memcpy(s_ctx.ctrl_xfer->data_buffer + sizeof(usb_setup_packet_t), payload, wLength);
    }
    s_ctx.ctrl_xfer->device_handle = s_ctx.dev_hdl;
    s_ctx.ctrl_xfer->bEndpointAddress = 0;
    s_ctx.ctrl_xfer->num_bytes = sizeof(usb_setup_packet_t) + wLength;
    s_ctx.ctrl_xfer->callback = ctrl_xfer_cb;
    s_ctx.ctrl_xfer->timeout_ms = 500;

    esp_err_t err = usb_host_transfer_submit_control(s_ctx.client_hdl, s_ctx.ctrl_xfer);
    if (err == ESP_OK) {
        if (xSemaphoreTake(s_ctx.ctrl_done, pdMS_TO_TICKS(600)) != pdTRUE) {
            err = ESP_ERR_TIMEOUT;
        } else if (s_ctx.ctrl_xfer->status != USB_TRANSFER_STATUS_COMPLETED) {
            err = ESP_FAIL;
        }
    }
    xSemaphoreGive(s_ctx.tx_mutex);
    return err;
}

static uint16_t ch34x_baud_factor(uint32_t baud) {
    switch (baud) {
        case 9600: return 0xB202;
        case 19200: return 0xD902;
        case 38400: return 0x6403;
        case 57600: return 0x9803;
        case 115200: return 0xCC03;
        case 230400: return 0xE603;
        default: {
            uint32_t clk = 1532620800UL;
            uint8_t ps = 3;
            uint32_t div = clk / baud;
            while (div > 0xFFF0 && ps > 0) {
                div >>= 3;
                ps--;
            }
            uint8_t factor = (uint8_t)(0x10000UL - (div > 0xFF00 ? 0xFF00 : div));
            return (uint16_t)(((uint16_t)factor << 8) | ps);
        }
    }
}

static esp_err_t apply_driver_line_and_signals(void) {
    if (!s_ctx.attached) return ESP_OK;
    const usb_serial_line_t ln = s_ctx.line;
    const uint16_t intf = (uint16_t)(s_ctx.ctrl_intf >= 0 ? s_ctx.ctrl_intf : s_ctx.data_intf);

    switch (s_ctx.driver) {
        case USB_DRV_CDC:
        case USB_DRV_PL2303: {
            uint8_t coding[7];
            coding[0] = (uint8_t)(ln.baud_rate & 0xFF);
            coding[1] = (uint8_t)((ln.baud_rate >> 8) & 0xFF);
            coding[2] = (uint8_t)((ln.baud_rate >> 16) & 0xFF);
            coding[3] = (uint8_t)((ln.baud_rate >> 24) & 0xFF);
            coding[4] = (ln.stop_bits == 2) ? 2 : 0;
            coding[5] = ln.parity;
            coding[6] = ln.data_bits ? ln.data_bits : 8;
            send_ctrl_req(0x21, 0x20, 0, intf, coding, sizeof(coding));
            uint16_t cls = (ln.dtr ? 0x0001 : 0) | (ln.rts ? 0x0002 : 0);
            return send_ctrl_req(0x21, 0x22, cls, intf, NULL, 0);
        }

        case USB_DRV_CP210X: {
            send_ctrl_req(0x41, 0x00, 0x0001, intf, NULL, 0); // IFC_ENABLE
            uint8_t br[4] = {
                (uint8_t)(ln.baud_rate & 0xFF),
                (uint8_t)((ln.baud_rate >> 8) & 0xFF),
                (uint8_t)((ln.baud_rate >> 16) & 0xFF),
                (uint8_t)((ln.baud_rate >> 24) & 0xFF),
            };
            send_ctrl_req(0x41, 0x1E, 0, intf, br, sizeof(br)); // SET_BAUDRATE
            uint16_t ctl = ((uint16_t)(ln.data_bits ? ln.data_bits : 8) << 8)
                         | ((uint16_t)(ln.parity & 0x0F) << 4)
                         | ((ln.stop_bits == 2) ? 2 : 0);
            send_ctrl_req(0x41, 0x03, ctl, intf, NULL, 0); // SET_LINE_CTL
            uint16_t mhs = 0x0300 | (ln.dtr ? 0x0001 : 0) | (ln.rts ? 0x0002 : 0);
            return send_ctrl_req(0x41, 0x07, mhs, intf, NULL, 0); // SET_MHS
        }

        case USB_DRV_CH34X: {
            uint16_t factor = ch34x_baud_factor(ln.baud_rate ? ln.baud_rate : 115200);
            uint16_t lcr = 0xC3; // RX+TX enable, 8N1
            send_ctrl_req(0x40, 0xA1, (uint16_t)((lcr << 8) | 0x9C), factor, NULL, 0);
            send_ctrl_req(0x40, 0x9A, 0x1312, factor, NULL, 0);
            uint16_t modem = (uint16_t)(~((ln.dtr ? 0x20 : 0) | (ln.rts ? 0x40 : 0)) & 0xFF);
            return send_ctrl_req(0x40, 0xA4, modem, 0, NULL, 0);
        }

        case USB_DRV_FTDI: {
            uint16_t ftdi_idx = (uint16_t)(intf + 1);
            send_ctrl_req(0x40, 0x00, 0, ftdi_idx, NULL, 0); // Reset
            uint32_t baud = ln.baud_rate ? ln.baud_rate : 9600;
            uint16_t div = (uint16_t)((3000000UL + (baud / 2)) / baud);
            if (baud == 3000000UL) div = 0;
            send_ctrl_req(0x40, 0x03, div, ftdi_idx, NULL, 0); // SetBaudRate
            uint16_t data_cfg = (ln.data_bits ? ln.data_bits : 8)
                              | ((uint16_t)(ln.parity & 0x07) << 8)
                              | ((ln.stop_bits == 2) ? (2U << 11) : 0);
            send_ctrl_req(0x40, 0x04, data_cfg, ftdi_idx, NULL, 0); // SetData
            uint16_t mhs = (ln.dtr ? 0x0101 : 0x0100) | (ln.rts ? 0x0202 : 0x0200);
            return send_ctrl_req(0x40, 0x01, mhs, ftdi_idx, NULL, 0); // SetModemCtrl
        }

        default:
            return ESP_OK;
    }
}

static void rx_xfer_cb(usb_transfer_t *xfer) {
    if (!s_ctx.attached || s_ctx.close_pending) {
        return;
    }
    if (xfer->status == USB_TRANSFER_STATUS_COMPLETED && xfer->actual_num_bytes > 0) {
        const uint8_t *payload = xfer->data_buffer;
        size_t len = (size_t)xfer->actual_num_bytes;

        // FTDI Bulk IN packets always carry a 2-byte modem status header per MPS frame.
        if (s_ctx.driver == USB_DRV_FTDI) {
            uint16_t mps = s_ctx.ep_in_mps ? s_ctx.ep_in_mps : 64;
            size_t offset = 0;
            while (offset < len) {
                size_t pkt = len - offset;
                if (pkt > mps) pkt = mps;
                if (pkt > 2 && s_ctx.rx_cb) {
                    s_ctx.rx_bytes += (pkt - 2);
                    s_ctx.rx_cb(payload + offset + 2, pkt - 2, s_ctx.cb_ctx);
                }
                offset += pkt;
            }
        } else if (s_ctx.rx_cb) {
            s_ctx.rx_bytes += len;
            s_ctx.rx_cb(payload, len, s_ctx.cb_ctx);
        }
    }

    if (s_ctx.attached && !s_ctx.close_pending && xfer->status != USB_TRANSFER_STATUS_NO_DEVICE) {
        usb_host_transfer_submit(xfer);
    }
}

static void tx_xfer_cb(usb_transfer_t *xfer) {
    (void)xfer;
    xSemaphoreGive(s_ctx.tx_done);
}

static void cleanup_device(void) {
    s_ctx.attached = false;
    s_ctx.dirty_session = false;
    if (s_ctx.rx_xfer) {
        usb_host_transfer_free(s_ctx.rx_xfer);
        s_ctx.rx_xfer = NULL;
    }
    if (s_ctx.tx_xfer) {
        usb_host_transfer_free(s_ctx.tx_xfer);
        s_ctx.tx_xfer = NULL;
    }
    if (s_ctx.ctrl_xfer) {
        usb_host_transfer_free(s_ctx.ctrl_xfer);
        s_ctx.ctrl_xfer = NULL;
    }
    if (s_ctx.dev_hdl) {
        if (s_ctx.data_intf >= 0) {
            usb_host_interface_release(s_ctx.client_hdl, s_ctx.dev_hdl, (uint8_t)s_ctx.data_intf);
        }
        if (s_ctx.ctrl_intf >= 0 && s_ctx.ctrl_intf != s_ctx.data_intf) {
            usb_host_interface_release(s_ctx.client_hdl, s_ctx.dev_hdl, (uint8_t)s_ctx.ctrl_intf);
        }
        usb_host_device_close(s_ctx.client_hdl, s_ctx.dev_hdl);
        s_ctx.dev_hdl = NULL;
    }
    s_ctx.ctrl_intf = -1;
    s_ctx.data_intf = -1;
    s_ctx.ep_in = 0;
    s_ctx.ep_out = 0;
    s_ctx.vid = 0;
    s_ctx.pid = 0;
    s_ctx.driver = USB_DRV_NONE;
    s_ctx.close_pending = false;
    ESP_LOGI(TAG, "USB device detached");
    notify_state();
}

static void open_and_claim_device(uint8_t dev_addr) {
    usb_device_handle_t dev = NULL;
    if (usb_host_device_open(s_ctx.client_hdl, dev_addr, &dev) != ESP_OK) {
        ESP_LOGW(TAG, "Failed to open USB addr %u", dev_addr);
        return;
    }

    const usb_device_desc_t *dev_desc = NULL;
    const usb_config_desc_t *cfg_desc = NULL;
    if (usb_host_get_device_descriptor(dev, &dev_desc) != ESP_OK ||
        usb_host_get_active_config_descriptor(dev, &cfg_desc) != ESP_OK) {
        usb_host_device_close(s_ctx.client_hdl, dev);
        return;
    }

    uint16_t vid = dev_desc->idVendor;
    uint16_t pid = dev_desc->idProduct;

    int found_ctrl_intf = -1;
    int found_data_intf = -1;
    int found_data_alt = 0;
    uint8_t found_ep_in = 0;
    uint16_t found_in_mps = 64;
    uint8_t found_ep_out = 0;
    uint16_t found_out_mps = 64;
    uint8_t data_class = 0;

    // Walk active configuration descriptor to locate CDC control + Bulk IN/OUT data interface.
    const uint8_t *p = (const uint8_t *)cfg_desc;
    const uint8_t *end = p + cfg_desc->wTotalLength;
    int cur_intf = -1;
    int cur_alt = 0;
    uint8_t cur_class = 0;
    uint8_t cand_in = 0, cand_out = 0;
    uint16_t cand_in_mps = 64, cand_out_mps = 64;

    while (p + 2 <= end && p[0] >= 2 && p + p[0] <= end) {
        uint8_t dtype = p[1];
        if (dtype == USB_B_DESCRIPTOR_TYPE_INTERFACE && p[0] >= sizeof(usb_intf_desc_t)) {
            if (cur_intf >= 0 && cand_in && cand_out && found_data_intf < 0) {
                found_data_intf = cur_intf;
                found_data_alt = cur_alt;
                found_ep_in = cand_in;
                found_in_mps = cand_in_mps;
                found_ep_out = cand_out;
                found_out_mps = cand_out_mps;
                data_class = cur_class;
            }
            const usb_intf_desc_t *id = (const usb_intf_desc_t *)p;
            cur_intf = id->bInterfaceNumber;
            cur_alt = id->bAlternateSetting;
            cur_class = id->bInterfaceClass;
            cand_in = 0;
            cand_out = 0;
            if (id->bInterfaceClass == USB_CLASS_COMM && found_ctrl_intf < 0) {
                found_ctrl_intf = id->bInterfaceNumber;
            }
        } else if (dtype == USB_B_DESCRIPTOR_TYPE_ENDPOINT && p[0] >= sizeof(usb_ep_desc_t) && cur_intf >= 0) {
            const usb_ep_desc_t *ep = (const usb_ep_desc_t *)p;
            if ((ep->bmAttributes & USB_BM_ATTRIBUTES_XFERTYPE_MASK) == USB_BM_ATTRIBUTES_XFER_BULK) {
                uint16_t mps = ep->wMaxPacketSize & 0x07FF;
                if (mps == 0) mps = 64;
                if (ep->bEndpointAddress & 0x80) {
                    if (!cand_in) {
                        cand_in = ep->bEndpointAddress;
                        cand_in_mps = mps;
                    }
                } else {
                    if (!cand_out) {
                        cand_out = ep->bEndpointAddress;
                        cand_out_mps = mps;
                    }
                }
            }
        }
        p += p[0];
    }
    if (cur_intf >= 0 && cand_in && cand_out && found_data_intf < 0) {
        found_data_intf = cur_intf;
        found_data_alt = cur_alt;
        found_ep_in = cand_in;
        found_in_mps = cand_in_mps;
        found_ep_out = cand_out;
        found_out_mps = cand_out_mps;
        data_class = cur_class;
    }

    if (found_data_intf < 0 || !found_ep_in || !found_ep_out) {
        ESP_LOGW(TAG, "USB %04x:%04x has no Bulk IN/OUT serial interface", vid, pid);
        usb_host_device_close(s_ctx.client_hdl, dev);
        return;
    }

    if (found_ctrl_intf >= 0 && found_ctrl_intf != found_data_intf) {
        usb_host_interface_claim(s_ctx.client_hdl, dev, (uint8_t)found_ctrl_intf, 0);
    }
    if (usb_host_interface_claim(s_ctx.client_hdl, dev, (uint8_t)found_data_intf, (uint8_t)found_data_alt) != ESP_OK) {
        ESP_LOGW(TAG, "Failed to claim USB data interface %d", found_data_intf);
        if (found_ctrl_intf >= 0 && found_ctrl_intf != found_data_intf) {
            usb_host_interface_release(s_ctx.client_hdl, dev, (uint8_t)found_ctrl_intf);
        }
        usb_host_device_close(s_ctx.client_hdl, dev);
        return;
    }

    usb_serial_driver_t drv = USB_DRV_GENERIC_BULK;
    if (found_ctrl_intf >= 0 || data_class == USB_CLASS_CDC_DATA || data_class == USB_CLASS_COMM || vid == VID_FNIRSI || vid == VID_PICO) {
        drv = USB_DRV_CDC;
    } else if (vid == VID_SILABS) {
        drv = USB_DRV_CP210X;
    } else if (vid == VID_WCH) {
        drv = USB_DRV_CH34X;
    } else if (vid == VID_FTDI) {
        drv = USB_DRV_FTDI;
    } else if (vid == VID_PROLIFIC) {
        drv = USB_DRV_PL2303;
    }

    // FNIRSI DPS-150 / DPS-150P defaults to 115200 8N1 with RTS asserted.
    if (vid == VID_FNIRSI && pid == PID_DPS150) {
        s_ctx.line.baud_rate = 115200;
        s_ctx.line.data_bits = 8;
        s_ctx.line.stop_bits = 1;
        s_ctx.line.parity = 0;
        s_ctx.line.rts = true;
    }

    size_t rx_buf_len = ((256 + found_in_mps - 1) / found_in_mps) * found_in_mps;
    usb_transfer_t *rx_xfer = NULL;
    usb_transfer_t *tx_xfer = NULL;
    usb_transfer_t *ctrl_xfer = NULL;
    if (usb_host_transfer_alloc(rx_buf_len, 0, &rx_xfer) != ESP_OK ||
        usb_host_transfer_alloc(512, 0, &tx_xfer) != ESP_OK ||
        usb_host_transfer_alloc(64, 0, &ctrl_xfer) != ESP_OK) {
        if (rx_xfer) usb_host_transfer_free(rx_xfer);
        if (tx_xfer) usb_host_transfer_free(tx_xfer);
        if (ctrl_xfer) usb_host_transfer_free(ctrl_xfer);
        usb_host_interface_release(s_ctx.client_hdl, dev, (uint8_t)found_data_intf);
        if (found_ctrl_intf >= 0 && found_ctrl_intf != found_data_intf) {
            usb_host_interface_release(s_ctx.client_hdl, dev, (uint8_t)found_ctrl_intf);
        }
        usb_host_device_close(s_ctx.client_hdl, dev);
        return;
    }

    s_ctx.dev_hdl = dev;
    s_ctx.vid = vid;
    s_ctx.pid = pid;
    s_ctx.driver = drv;
    s_ctx.ctrl_intf = found_ctrl_intf;
    s_ctx.data_intf = found_data_intf;
    s_ctx.ep_in = found_ep_in;
    s_ctx.ep_in_mps = found_in_mps;
    s_ctx.ep_out = found_ep_out;
    s_ctx.ep_out_mps = found_out_mps;
    s_ctx.rx_xfer = rx_xfer;
    s_ctx.tx_xfer = tx_xfer;
    s_ctx.ctrl_xfer = ctrl_xfer;
    s_ctx.close_pending = false;
    s_ctx.dirty_session = false;
    s_ctx.attached = true;

    apply_driver_line_and_signals();

    s_ctx.rx_xfer->device_handle = dev;
    s_ctx.rx_xfer->bEndpointAddress = found_ep_in;
    s_ctx.rx_xfer->num_bytes = rx_buf_len;
    s_ctx.rx_xfer->callback = rx_xfer_cb;
    usb_host_transfer_submit(s_ctx.rx_xfer);

    ESP_LOGI(TAG, "Attached USB %04x:%04x (%s, IN=0x%02x OUT=0x%02x, %lu baud)",
             vid, pid, usb_serial_driver_name(drv), found_ep_in, found_ep_out,
             (unsigned long)s_ctx.line.baud_rate);
    notify_state();
}

static void client_event_cb(const usb_host_client_event_msg_t *msg, void *arg) {
    (void)arg;
    if (msg->event == USB_HOST_CLIENT_EVENT_NEW_DEV) {
        if (!s_ctx.attached) {
            s_ctx.pending_dev_addr = msg->new_dev.address;
        }
    } else if (msg->event == USB_HOST_CLIENT_EVENT_DEV_GONE) {
        if (s_ctx.dev_hdl == msg->dev_gone.dev_hdl) {
            s_ctx.close_pending = true;
        }
    }
}

static void usb_lib_task(void *arg) {
    (void)arg;
    while (1) {
        uint32_t event_flags = 0;
        usb_host_lib_handle_events(portMAX_DELAY, &event_flags);
        if (event_flags & USB_HOST_LIB_EVENT_FLAGS_NO_CLIENTS) {
            usb_host_device_free_all();
        }
    }
}

static void usb_client_task(void *arg) {
    (void)arg;
    const usb_host_client_config_t client_cfg = {
        .is_synchronous = false,
        .max_num_event_msg = 5,
        .async = {
            .client_event_callback = client_event_cb,
            .callback_arg = NULL,
        },
    };
    ESP_ERROR_CHECK(usb_host_client_register(&client_cfg, &s_ctx.client_hdl));
    s_ctx.host_running = true;
    notify_state();

    while (1) {
        usb_host_client_handle_events(s_ctx.client_hdl, pdMS_TO_TICKS(50));
        if (s_ctx.close_pending) {
            cleanup_device();
        }
        if (!s_ctx.attached && s_ctx.pending_dev_addr != 0) {
            uint8_t addr = s_ctx.pending_dev_addr;
            s_ctx.pending_dev_addr = 0;
            open_and_claim_device(addr);
        }
    }
}

esp_err_t usb_serial_host_start(usb_serial_rx_cb_t rx_cb, usb_serial_state_cb_t state_cb, void *cb_ctx) {
    s_ctx.rx_cb = rx_cb;
    s_ctx.state_cb = state_cb;
    s_ctx.cb_ctx = cb_ctx;
    s_ctx.lock = xSemaphoreCreateMutex();
    s_ctx.tx_mutex = xSemaphoreCreateMutex();
    s_ctx.tx_done = xSemaphoreCreateBinary();
    s_ctx.ctrl_done = xSemaphoreCreateBinary();

    const usb_host_config_t host_cfg = {
        .skip_phy_setup = false,
        .intr_flags = ESP_INTR_FLAG_LEVEL1,
    };
    ESP_RETURN_ON_ERROR(usb_host_install(&host_cfg), TAG, "usb_host_install failed");

    xTaskCreatePinnedToCore(usb_lib_task, "usb_lib", 4096, NULL, 5, NULL, 0);
    xTaskCreatePinnedToCore(usb_client_task, "usb_psu", 4096, NULL, 5, NULL, 0);
    return ESP_OK;
}

esp_err_t usb_serial_host_write(const uint8_t *data, size_t len, uint32_t timeout_ms) {
    if (!data || len == 0) return ESP_OK;
    if (!s_ctx.attached || !s_ctx.dev_hdl || !s_ctx.tx_xfer) {
        return ESP_ERR_INVALID_STATE;
    }

    s_ctx.dirty_session = true;
    size_t sent = 0;
    while (sent < len) {
        size_t chunk = len - sent;
        if (chunk > s_ctx.tx_xfer->data_buffer_size) {
            chunk = s_ctx.tx_xfer->data_buffer_size;
        }
        if (xSemaphoreTake(s_ctx.tx_mutex, pdMS_TO_TICKS(timeout_ms)) != pdTRUE) {
            return ESP_ERR_TIMEOUT;
        }
        if (!s_ctx.attached || !s_ctx.dev_hdl || !s_ctx.tx_xfer) {
            xSemaphoreGive(s_ctx.tx_mutex);
            return ESP_ERR_INVALID_STATE;
        }
        xSemaphoreTake(s_ctx.tx_done, 0);
        memcpy(s_ctx.tx_xfer->data_buffer, data + sent, chunk);
        s_ctx.tx_xfer->device_handle = s_ctx.dev_hdl;
        s_ctx.tx_xfer->bEndpointAddress = s_ctx.ep_out;
        s_ctx.tx_xfer->num_bytes = chunk;
        s_ctx.tx_xfer->callback = tx_xfer_cb;
        s_ctx.tx_xfer->timeout_ms = timeout_ms;

        esp_err_t err = usb_host_transfer_submit(s_ctx.tx_xfer);
        if (err == ESP_OK) {
            if (xSemaphoreTake(s_ctx.tx_done, pdMS_TO_TICKS(timeout_ms + 100)) != pdTRUE) {
                err = ESP_ERR_TIMEOUT;
            } else if (s_ctx.tx_xfer->status != USB_TRANSFER_STATUS_COMPLETED) {
                err = ESP_FAIL;
            } else {
                s_ctx.tx_bytes += chunk;
            }
        }
        xSemaphoreGive(s_ctx.tx_mutex);
        if (err != ESP_OK) return err;
        sent += chunk;
    }
    return ESP_OK;
}

esp_err_t usb_serial_host_set_line(const usb_serial_line_t *line) {
    if (!line) return ESP_ERR_INVALID_ARG;
    s_ctx.line = *line;
    esp_err_t err = apply_driver_line_and_signals();
    notify_state();
    return err;
}

esp_err_t usb_serial_host_set_signals(bool dtr, bool rts) {
    s_ctx.line.dtr = dtr;
    s_ctx.line.rts = rts;
    esp_err_t err = apply_driver_line_and_signals();
    notify_state();
    return err;
}

void usb_serial_host_get_status(usb_serial_status_t *out) {
    if (!out) return;
    out->host_running = s_ctx.host_running;
    out->attached = s_ctx.attached;
    out->vid = s_ctx.vid;
    out->pid = s_ctx.pid;
    out->driver = s_ctx.driver;
    out->line = s_ctx.line;
    out->rx_bytes = s_ctx.rx_bytes;
    out->tx_bytes = s_ctx.tx_bytes;
}

static uint16_t modbus_crc16(const uint8_t *buf, size_t len) {
    uint16_t crc = 0xFFFF;
    for (size_t i = 0; i < len; i++) {
        crc ^= buf[i];
        for (int b = 0; b < 8; b++) {
            crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
        }
    }
    return crc;
}

void usb_serial_host_emergency_off(void) {
    if (!s_ctx.attached || !s_ctx.dirty_session) {
        return;
    }
    ESP_LOGW(TAG, "Wireless link lost while PSU session active -> forcing PSU output OFF");
    if (s_ctx.vid == VID_FNIRSI && s_ctx.pid == PID_DPS150) {
        // FNIRSI DPS-150 / DPS-150P: REG_OUTPUT (0xDB) = 0, then CMD_SESSION (0xC1) = 0 (unlock local buttons)
        static const uint8_t dps_off[6] = {0xF1, 0xB1, 0xDB, 0x01, 0x00, 0xDC};
        static const uint8_t dps_unlock[6] = {0xF1, 0xC1, 0x00, 0x01, 0x00, 0x01};
        usb_serial_host_write(dps_off, sizeof(dps_off), 300);
        vTaskDelay(pdMS_TO_TICKS(50));
        usb_serial_host_write(dps_unlock, sizeof(dps_unlock), 300);
    } else if (s_ctx.vid == VID_WCH && s_ctx.pid == PID_CH340 && s_ctx.line.baud_rate == 115200) {
        // Riden RD6006 Modbus RTU: Slave 1 Write Single Register 0x0012 (OUTPUT) = 0x0000
        uint8_t frame[8] = {0x01, 0x06, 0x00, 0x12, 0x00, 0x00, 0x00, 0x00};
        uint16_t crc = modbus_crc16(frame, 6);
        frame[6] = (uint8_t)(crc & 0xFF);
        frame[7] = (uint8_t)((crc >> 8) & 0xFF);
        usb_serial_host_write(frame, sizeof(frame), 300);
    } else if (s_ctx.vid == VID_PICO) {
        static const char pico_off[] = "OUTP OFF\nSYST:LOC\n";
        usb_serial_host_write((const uint8_t *)pico_off, sizeof(pico_off) - 1, 300);
    } else if (s_ctx.line.baud_rate <= 38400) {
        // SCPI RS-232 instruments (Keithley 2401 / Keysight E3640A)
        static const char scpi_off[] = ":OUTP OFF\r\nOUTP OFF\r\nSYST:LOC\r\n";
        usb_serial_host_write((const uint8_t *)scpi_off, sizeof(scpi_off) - 1, 300);
    }
    s_ctx.dirty_session = false;
}
