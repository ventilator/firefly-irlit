"""Control-only DirectShow filter: no video stream or RGB conversion is opened."""

from ctypes import POINTER, c_long, c_ulong, c_void_p

from comtypes import COMMETHOD, GUID, HRESULT, IUnknown, CoCreateInstance
from comtypes.persist import IPropertyBag
from comtypes.automation import VARIANT


class Moniker(IUnknown):
    _iid_ = GUID("{0000000F-0000-0000-C000-000000000046}")
    _methods_ = [
        COMMETHOD([], HRESULT, name)
        for name in ("GetClassID", "IsDirty", "Load", "Save", "GetSizeMax")
    ] + [
        COMMETHOD([], HRESULT, name,
                  (["in"], c_void_p, "context"), (["in"], c_void_p, "left"),
                  (["in"], POINTER(GUID), "iid"),
                  (["out"], POINTER(POINTER(IUnknown)), "object"))
        for name in ("BindToObject", "BindToStorage")
    ]


class EnumMoniker(IUnknown):
    _iid_ = GUID("{00000102-0000-0000-C000-000000000046}")
    _methods_ = [
        COMMETHOD([], HRESULT, "Next", (["in"], c_ulong, "count"),
                  (["out"], POINTER(POINTER(Moniker)), "moniker"),
                  (["out"], POINTER(c_ulong), "fetched")),
    ]


class DeviceEnum(IUnknown):
    _iid_ = GUID("{29840822-5B84-11D0-BD3B-00A0C911CE86}")
    _methods_ = [
        COMMETHOD([], HRESULT, "CreateClassEnumerator",
                  (["in"], POINTER(GUID), "category"),
                  (["out"], POINTER(POINTER(EnumMoniker)), "enumerator"),
                  (["in"], c_ulong, "flags")),
    ]


class CameraControl(IUnknown):
    _iid_ = GUID("{C6E13370-30AC-11D0-A18C-00A0C9118956}")
    _methods_ = [
        COMMETHOD([], HRESULT, "GetRange", (["in"], c_long, "property"),
                  *[(["out"], POINTER(c_long), name)
                    for name in ("minimum", "maximum", "step", "default", "flags")]),
        COMMETHOD([], HRESULT, "Set", (["in"], c_long, "property"),
                  (["in"], c_long, "value"), (["in"], c_long, "flags")),
        COMMETHOD([], HRESULT, "Get", (["in"], c_long, "property"),
                  (["out"], POINTER(c_long), "value"), (["out"], POINTER(c_long), "flags")),
    ]


def open_control(device_name):
    devices = CoCreateInstance(
        GUID("{62BE5D10-60EB-11D0-BD3B-00A0C911CE86}"), interface=DeviceEnum)
    enumerator = devices.CreateClassEnumerator(
        GUID("{860BB310-5D01-11D0-BD3B-00A0C911CE86}"), 0)
    if enumerator:
        while True:
            moniker, fetched = enumerator.Next(1)
            if not fetched:
                break
            bag = moniker.BindToStorage(None, None, IPropertyBag._iid_).QueryInterface(IPropertyBag)
            if bag.Read("FriendlyName", VARIANT(), None) == device_name:
                device = moniker.BindToObject(
                    None, None, GUID("{56A86895-0AD4-11CE-B03A-0020AF0BA770}"))
                return device.QueryInterface(CameraControl)
    raise RuntimeError(f"DirectShow control interface not found for {device_name}.")


def close_shutter(control):
    control.Set(3, 0x8000, 2)  # CameraControl_Zoom, manual; vendor shutter command.
