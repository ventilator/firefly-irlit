idf_component_register(
    SRCS "main.c" "usb_serial_host.c"
    INCLUDE_DIRS "."
    REQUIRES bt nvs_flash esp_wifi esp_netif esp_event esp_http_server esp_driver_gpio esp_timer
)
