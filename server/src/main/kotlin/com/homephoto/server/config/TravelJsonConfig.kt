package com.homephoto.server.config

import com.fasterxml.jackson.databind.DeserializationFeature
import com.homephoto.server.api.*
import org.springframework.context.annotation.Configuration
import org.springframework.http.MediaType
import org.springframework.http.converter.HttpMessageConverter
import org.springframework.http.converter.json.MappingJackson2HttpMessageConverter
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer

/** 여행의 사진 ID·인원·버전을 소수에서 정수로 절삭하거나 누락된 버전을 0으로 해석하지 않는다. */
@Configuration
class TravelJsonConfig : WebMvcConfigurer {
    override fun extendMessageConverters(converters: MutableList<HttpMessageConverter<*>>) {
        for (converter in converters.filterIsInstance<MappingJackson2HttpMessageConverter>()) {
            val strict = converter.objectMapper.copy()
                .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
                .enable(DeserializationFeature.FAIL_ON_NULL_FOR_PRIMITIVES)
            for (type in listOf(CreateTrip::class, EditTrip::class, EditPhotos::class, EditCover::class,
                EditEvent::class, EditNote::class)) {
                converter.registerObjectMappersForType(type.java) { it[MediaType.APPLICATION_JSON] = strict }
            }
        }
    }
}
