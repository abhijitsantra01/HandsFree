"""Typed application settings loaded from environment / .env."""

from functools import lru_cache
from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


def parse_audio_device(value: object) -> int | str | None:
    """Parse audio device setting: numeric string -> int, text -> str, blank -> None."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    text = str(value).strip()
    if not text:
        return None
    if text.isdigit():
        return int(text)
    return text


class Settings(BaseSettings):
    """Runtime configuration for the SkyDiveLite local backend."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    SKYDIVE_HOST: str = "127.0.0.1"
    SKYDIVE_PORT: int = 8765
    SKYDIVE_LOCAL_TOKEN: str = ""
    ALLOWED_PROFILE_ID: str = "AgentDev"
    ALLOWED_EXTENSION_ID: str = ""
    GEMINI_API_KEY: str = ""
    GEMINI_MODEL: str = "gemini-4-live"
    GEMINI_LIVE_MODEL: str = "gemini-4-live"
    GEMINI_THINKING_LEVEL: str = "minimal"
    GEMINI_INCLUDE_THOUGHTS: bool = False
    VOICE_LANGUAGE_CODE: str = "en-US"
    VOICE_STANDBY_TIMEOUT_S: float = 90.0
    VAD_SPEECH_THRESHOLD: float = 0.5
    VOICE_SOFT_SLEEP_SEC: float = 0.0
    VOICE_DEEP_SLEEP_SEC: float = 25.0
    VOICE_WAKE_VAD_THRESHOLD: float = 0.35
    VOICE_WAKE_CONSECUTIVE_FRAMES: int = 1
    VOICE_PREROLL_MS: int = 1200
    AUDIO_INPUT_DEVICE: int | str | None = None
    AUDIO_OUTPUT_DEVICE: int | str | None = None
    AUDIO_PREFERRED_MIC_NAME: str = "OPPO"

    @field_validator("AUDIO_INPUT_DEVICE", "AUDIO_OUTPUT_DEVICE", mode="before")
    @classmethod
    def _validate_audio_device(cls, v: object) -> int | str | None:
        return parse_audio_device(v)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
