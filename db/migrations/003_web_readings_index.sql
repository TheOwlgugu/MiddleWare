-- Web 最新读数、趋势、历史分页与导出共用的设备和指标索引。
CREATE INDEX idx_readings_device_type_time ON readings (device_id, data_type, recorded_at, id);
