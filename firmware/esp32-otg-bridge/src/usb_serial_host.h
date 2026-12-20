#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    USB_DRV_NONE = 0,
    USB_DRV_CDC,
    USB_DRV_CP210X,
    USB_DRV_CH34X,
    USB_DRV_FTDI,
    USB_DRV_PL2303,
    USB_DRV_GENERIC_BULK,
} usb_serial_driver_t;

typedef struct {
    uint32_t baud_rate;
    uint8_t data_bits;   // 7 or 8
    uint8_t stop_bits;   // 1 or 2
    uint8_t parity;      // 0=none, 1=odd, 2=even
    bool dtr;
    bool rts;
} usb_serial_line_t;

typedef struct {
    bool host_running;
    bool attached;
    uint16_t vid;
    uint16_t pid;
    usb_serial_driver_t driver;
    usb_serial_line_t line;
    uint64_t rx_bytes;
    uint64_t tx_bytes;
} usb_serial_status_t;

typedef void (*usb_serial_rx_cb_t)(const uint8_t *data, size_t len, void *ctx);
typedef void (*usb_serial_state_cb_t)(const usb_serial_status_t *status, void *ctx);

esp_err_t usb_serial_host_start(usb_serial_rx_cb_t rx_cb, usb_serial_state_cb_t state_cb, void *cb_ctx);
esp_err_t usb_serial_host_write(const uint8_t *data, size_t len, uint32_t timeout_ms);
esp_err_t usb_serial_host_set_line(const usb_serial_line_t *line);
esp_err_t usb_serial_host_set_signals(bool dtr, bool rts);
void usb_serial_host_get_status(usb_serial_status_t *out);
const char *usb_serial_driver_name(usb_serial_driver_t drv);

/**
 * Hardware link-loss failsafe: turns attached PSU output OFF and releases local buttons
 * if wireless connectivity drops mid-session.
 */
void usb_serial_host_emergency_off(void);

#ifdef __cplusplus
}
#endif
